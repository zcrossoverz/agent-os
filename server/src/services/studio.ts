import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Core } from '../core/core.js';
import { toMedia } from '../core/mappers.js';
import type { Agent, AssetLicense, Media, MediaKind, Project, Run, Task } from '../core/types.js';
import { badRequest, forbidden, newId, notFound, nowIso, slugify, truncate } from '../util/util.js';

/**
 * AgentOS Studio: a project of kind "studio" is a video channel. Episodes are epics whose stage
 * tasks follow the channel's pipeline; gated stages wait for the owner (or, in full-auto mode, are
 * approved automatically with the decision logged). Agents register the files they produce on the
 * runner as media, and the runner uploads them so the dashboard can play them.
 */

export interface StageDef {
  /** Short stable key, e.g. "P4" or "script". Used in task titles and branch names. */
  key: string;
  title: string;
  /** Agent handle (slug) that does this stage. */
  role: string;
  /** Agent handle that reviews it (defaults to the PM). */
  reviewer?: string;
  /** Owner approval before the stage completes. */
  gate: boolean;
  /** What to do; becomes the task description. {dir} expands to the episode folder. */
  description: string;
  /** Testable outputs; becomes the acceptance criteria. */
  acceptance: string;
}

export interface StudioConfig {
  /** Pipeline stages, in order. Each stage depends on the previous one. */
  pipeline: StageDef[];
  /** manual: gates wait for the owner. auto: gates pass automatically and the decision is logged (only while the project is autonomous). */
  gateMode: 'manual' | 'auto';
  /** Episode folder inside the channel repository. {code} and {slug} expand. */
  episodeDir: string;
  tts: { provider: string; voice: string; speed: number; lang: string };
  render: { previewHeight: number; finalHeight: number; fps: number; aspect: string };
  loudness: { integratedLufs: number; truePeakDb: number; lra: number };
  /** Optional paid image generation plugin. Off by default: art is drawn as SVG in code. */
  imageApi: { enabled: boolean; provider: string | null };
  /** Largest file the runner uploads to the control plane; bigger files stay on the runner. */
  maxUploadMb: number;
}

export const STUDIO_ROLES: { slug: string; name: string; role: string; is_pm?: boolean; tool_profile?: 'standard' | 'readonly'; instructions: string }[] = [
  {
    slug: 'producer',
    name: 'Producer',
    role: 'Producer',
    is_pm: true,
    instructions:
      "You run the channel like a showrunner. You own the idea backlog, episode plans and the schedule. Turn the owner's objectives into episodes (create_episode is done by AgentOS; you keep the episode's stage tasks moving), keep the bible and the pipeline docs current, unblock the crew, and report to the owner concisely. You write the idea/packaging stage yourself: honest titles, thumbnail concepts, and scores for curiosity, search demand, visual potential, originality and effort. Flag ideas without a strong, honest package and duplicates of past episodes.",
  },
  {
    slug: 'writer',
    name: 'Writer',
    role: 'Researcher & Scriptwriter',
    instructions:
      'You research with real, citable sources and write outlines and full scripts with a scene breakdown in the channel voice. Every factual claim links to a source in sources.md; mark anything unsourced. Rotate story structures and run the anti-template check against recent episodes (structure, hook, ending, recurring lines) before you submit. You also write the voice script (voice/lines.json) that the Sound Designer synthesizes.',
  },
  {
    slug: 'factcheck',
    name: 'Fact Checker',
    role: 'Fact Checker',
    tool_profile: 'readonly',
    instructions:
      'You review research and scripts. Check every claim against its source, flag unsourced or overstated claims, misleading titles, and banned tropes from the bible. Approve only when every claim is sourced and the script respects the bible. You do not edit files: give precise, actionable comments.',
  },
  {
    slug: 'artist',
    name: 'Art Director',
    role: 'Art Director & Animator',
    instructions:
      "You turn scripts into storyboards (shot type, characters, background, on-screen text, timing per scene) and build the visuals in code: SVG backgrounds, props and characters in the channel style and palette, character poses/expressions with lip-sync from the voice timings, motion graphics, and ambient life (respect calm mode for complex explanations). Keep the look consistent with the character library and style guide. Do not use paid image APIs unless the studio config enables them.",
  },
  {
    slug: 'sound',
    name: 'Sound Designer',
    role: 'Voice & Sound Designer',
    instructions:
      'You produce the voice track with the agentos-studio CLI (per-character voices, the pronunciation dictionary, pace and emotion), captions and lip-sync timings, and pick music and sound effects ONLY from licensed or royalty-free sources. Log every third-party audio asset with log_asset_license before you use it. Normalize loudness for YouTube.',
  },
  {
    slug: 'editor',
    name: 'Editor',
    role: 'Editor & Publisher',
    instructions:
      'You assemble and render: low-res previews for review, the final 1080p/4K render, the audio mix and loudness pass, subtitles, and the publish package (A/B titles, thumbnail, description with chapters, tags, captions, the pre-publish checklist: platform policy, copyright and licenses, misleading-title check, AI/synthetic content disclosure, made-for-kids setting). Register every preview and render with register_media so the owner can watch it.',
  },
];

const S = (key: string, title: string, role: string, gate: boolean, description: string, acceptance: string, reviewer?: string): StageDef => ({ key, title, role, gate, description, acceptance, reviewer });

/** Generic pipeline; a channel replaces it with its own (e.g. MoonaLab's P0–P12) in its studio settings. */
export const DEFAULT_PIPELINE: StageDef[] = [
  S('idea', 'Idea & package', 'producer', true,
    'Pin down the episode idea and its package in {dir}/idea.md: the hook, 3 honest title options, a thumbnail concept, scores (curiosity, search demand, visual potential, originality, effort, 1–5 each) and a duplicate check against past episodes.',
    'idea.md exists with title options, thumbnail concept, scores and a duplicate check. Weak or dishonest packages are flagged, not hidden.'),
  S('research', 'Research', 'writer', false,
    'Research the topic. Write {dir}/sources.md: every claim the episode will make, each with a working source link and a short quote or note.',
    'sources.md lists the claims with sources; unsourced claims are marked.', 'factcheck'),
  S('script', 'Script', 'writer', true,
    'Write {dir}/script.md (outline, then the full script split into numbered scenes) in the channel voice, using a story structure not used in the last episodes. Write {dir}/voice/lines.json for TTS: [{"id":"s01-01","speaker":"host","text":"..."}]. Run the anti-template check against the recent episodes and note the result at the end of script.md.',
    'script.md has numbered scenes and passes the anti-template check; every claim maps to sources.md; voice/lines.json covers the whole script.', 'factcheck'),
  S('storyboard', 'Storyboard', 'artist', true,
    'Write {dir}/storyboard.json: one entry per scene with shot type, characters and expressions, background, props, on-screen text, motion notes, calm mode on/off, and target duration. Render a contact sheet of key frames (PNG) and register it with register_media.',
    'storyboard.json covers every scene; a key-frame contact sheet is registered as media.'),
  S('voice', 'Voice & captions', 'sound', false,
    'Synthesize {dir}/voice/lines.json with `agentos-studio tts` (apply the pronunciation dictionary), then `agentos-studio captions` and `agentos-studio lipsync`. Register voice.wav for review.',
    'voice/voice.wav, voice/timings.json, voice/captions.srt and voice/visemes.json exist; the pronunciation dictionary is applied.'),
  S('visuals', 'Visuals & animation', 'artist', false,
    'Build the scenes in code in the channel style: SVG backgrounds/props/characters, poses and expressions, lip-sync from voice/visemes.json, motion graphics and ambient life. Keep characters on-model with the character library.',
    'Every storyboard scene is implemented; characters stay on-model; the project renders without errors.'),
  S('preview', 'Preview render', 'editor', true,
    'Render a low-res preview of the whole episode with the voice track and captions. Register it with register_media (kind video) so the owner can review timing, look and pacing.',
    'A full-length preview video is registered as media and plays end to end.'),
  S('final', 'Final render & mix', 'editor', false,
    'Mix voice, music and SFX (licensed or royalty-free only, each logged with log_asset_license), normalize loudness with `agentos-studio audio loudnorm`, render the final video at the configured resolution, and mux subtitles. Register the final (upload=false if it is larger than the upload limit) and a preview of it.',
    'Final video at the configured resolution, integrated loudness at the target (±1 LU), every third-party asset logged with its license.'),
  S('package', 'Publish package', 'editor', true,
    'Write {dir}/publish.md: A/B titles, description with chapters (timestamps from the final cut), tags, captions file, thumbnail (PNG, registered as media), and the pre-publish checklist: platform policy, copyright and licenses (all assets logged), misleading-title check, AI/synthetic content disclosure, made-for-kids setting.',
    'publish.md is complete, the checklist has no open items, and the thumbnail is registered.'),
];

export const DEFAULT_STUDIO_CONFIG: StudioConfig = {
  pipeline: DEFAULT_PIPELINE,
  gateMode: 'manual',
  episodeDir: 'episodes/{code}-{slug}',
  tts: { provider: 'kokoro', voice: 'af_heart', speed: 1, lang: 'a' },
  render: { previewHeight: 540, finalHeight: 1080, fps: 30, aspect: '16:9' },
  loudness: { integratedLufs: -14, truePeakDb: -1, lra: 11 },
  imageApi: { enabled: false, provider: null },
  maxUploadMb: 1024,
};

export interface CreateChannelInput {
  name: string;
  key?: string;
  description?: string;
  repo_url?: string | null;
  base_branch?: string;
  runner_id?: string | null;
  account_id?: string | null;
  autonomy?: Project['autonomy'];
  studio?: Partial<StudioConfig>;
  /** Initial channel docs (slug → { title, body }), e.g. the bible and the style guide. */
  docs?: Record<string, { title: string; body: string }>;
}

export interface CreateEpisodeInput {
  title: string;
  /** Episode code, e.g. "EP05". Defaults to the next number. */
  code?: string;
  brief?: string;
  /** Start at this stage (earlier stages are skipped, e.g. when the outline already exists). */
  start_stage?: string;
  priority?: number;
}

export interface Episode {
  epic: Task;
  code: string;
  dir: string;
  stages: (Task & { media_count: number; pending_gate: number | null })[];
  current_stage: string | null;
  progress: { done: number; total: number };
  media_count: number;
}

const MEDIA_KINDS: MediaKind[] = ['video', 'audio', 'image', 'subtitle', 'document', 'other'];
const MIME: Record<string, string> = {
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mkv': 'video/x-matroska',
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.svg': 'image/svg+xml',
  '.srt': 'text/plain; charset=utf-8', '.vtt': 'text/vtt', '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json', '.pdf': 'application/pdf',
};

export function mimeFor(file: string): string {
  return MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

export function guessMediaKind(file: string): MediaKind {
  const m = mimeFor(file);
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  if (m.startsWith('image/')) return 'image';
  if (/\.(srt|vtt)$/i.test(file)) return 'subtitle';
  if (/\.(md|txt|json|pdf)$/i.test(file)) return 'document';
  return 'other';
}

/** Normalize an agent-supplied path to a safe path relative to its worktree. */
export function normalizeRelPath(p: string, workspace?: string | null): string {
  let v = String(p ?? '').trim().replace(/\\/g, '/');
  if (!v) throw badRequest('path is required');
  if (workspace) {
    const ws = workspace.replace(/\\/g, '/').replace(/\/+$/, '');
    if (v.toLowerCase().startsWith(ws.toLowerCase() + '/')) v = v.slice(ws.length + 1);
  }
  if (v.startsWith('./')) v = v.slice(2);
  if (/^([a-z]:)?\//i.test(v)) throw badRequest('Give the path relative to your worktree (e.g. episodes/EP05-goosebumps/preview.mp4)');
  const parts = v.split('/').filter((s) => s && s !== '.');
  if (parts.some((s) => s === '..')) throw badRequest('The path must stay inside your worktree');
  if (parts[0] === '.git') throw badRequest('Not allowed: .git');
  return parts.join('/');
}

export class StudioService {
  constructor(private core: Core) {}
  private get db() {
    return this.core.db;
  }

  // ---------------------------------------------------------------- config

  config(project: Project): StudioConfig {
    const s = project.studio ?? {};
    return {
      ...DEFAULT_STUDIO_CONFIG,
      ...s,
      pipeline: Array.isArray(s.pipeline) && s.pipeline.length ? s.pipeline : DEFAULT_STUDIO_CONFIG.pipeline,
      tts: { ...DEFAULT_STUDIO_CONFIG.tts, ...(s.tts ?? {}) },
      render: { ...DEFAULT_STUDIO_CONFIG.render, ...(s.render ?? {}) },
      loudness: { ...DEFAULT_STUDIO_CONFIG.loudness, ...(s.loudness ?? {}) },
      imageApi: { ...DEFAULT_STUDIO_CONFIG.imageApi, ...(s.imageApi ?? {}) },
    };
  }

  validatePipeline(stages: StageDef[]) {
    if (!Array.isArray(stages) || !stages.length) throw badRequest('The pipeline needs at least one stage');
    const keys = new Set<string>();
    for (const st of stages) {
      if (!st?.key || !/^[A-Za-z0-9_-]{1,24}$/.test(st.key)) throw badRequest(`Invalid stage key "${st?.key}" (letters, digits, - and _, up to 24)`);
      if (keys.has(st.key.toLowerCase())) throw badRequest(`Duplicate stage key ${st.key}`);
      keys.add(st.key.toLowerCase());
      if (!st.title?.trim()) throw badRequest(`Stage ${st.key} needs a title`);
      if (!st.role?.trim()) throw badRequest(`Stage ${st.key} needs a role (agent handle)`);
    }
  }

  updateConfig(projectId: string, patch: Partial<StudioConfig>, actor = 'owner'): StudioConfig {
    const p = this.core.projects.get(projectId);
    if (p.kind !== 'studio') throw badRequest(`${p.name} is not a studio project`);
    const next = { ...(p.studio ?? {}), ...patch };
    if (patch.pipeline) this.validatePipeline(patch.pipeline);
    if (patch.gateMode && !['manual', 'auto'].includes(patch.gateMode)) throw badRequest('gateMode must be manual or auto');
    this.db.update('projects', p.id, { studio: JSON.stringify(next), updated_at: nowIso() });
    this.writePipelineDoc(p.id, actor);
    this.core.activity(p.id, actor, 'studio.config_updated', `Studio settings updated (${Object.keys(patch).join(', ')})`, { type: 'project', id: p.id });
    this.core.bus.change({ topic: 'projects', projectId: p.id, id: p.id });
    return this.config(this.core.projects.get(p.id));
  }

  /** Mirror the pipeline into a doc so agents (and the owner) can read it with read_doc. */
  writePipelineDoc(projectId: string, actor: string) {
    const p = this.core.projects.get(projectId);
    const c = this.config(p);
    const lines = [
      `# ${p.name} production pipeline`,
      '',
      `Gates: **${c.gateMode === 'auto' ? 'full auto (gates pass automatically while the project is autonomous; decisions are logged)' : 'manual (the owner approves each gated stage)'}**. Episode folder: \`${c.episodeDir}\`.`,
      `Voice: ${c.tts.provider} / ${c.tts.voice} (speed ${c.tts.speed}). Render: preview ${c.render.previewHeight}p, final ${c.render.finalHeight}p @ ${c.render.fps} fps, ${c.render.aspect}. Loudness: ${c.loudness.integratedLufs} LUFS integrated, ${c.loudness.truePeakDb} dBTP.`,
      `Paid image API: ${c.imageApi.enabled ? `enabled (${c.imageApi.provider})` : 'disabled: draw art as SVG in code'}.`,
      '',
      '| # | Stage | Who | Gate | Output |',
      '|---|---|---|---|---|',
      ...c.pipeline.map((s, i) => `| ${i + 1} | **${s.key}** ${s.title} | @${s.role}${s.reviewer ? ` (review @${s.reviewer})` : ''} | ${s.gate ? '✋' : ''} | ${s.acceptance.replace(/\|/g, '/').replace(/\n/g, ' ')} |`),
      '',
      ...c.pipeline.map((s) => `## ${s.key} · ${s.title}\n\n${s.description}\n\n**Done when:** ${s.acceptance}`),
    ];
    this.core.knowledge.upsertDoc(projectId, 'pipeline', 'Production pipeline', lines.join('\n'), actor);
  }

  // ---------------------------------------------------------------- channels and episodes

  createChannel(input: CreateChannelInput, actor = 'owner'): Project {
    const studio = { ...(input.studio ?? {}) };
    if (studio.pipeline) this.validatePipeline(studio.pipeline);
    const project = this.core.projects.create(
      {
        name: input.name,
        key: input.key,
        description: input.description,
        repo_url: input.repo_url,
        base_branch: input.base_branch,
        runner_id: input.runner_id,
        autonomy: input.autonomy ?? 'autonomous',
        coordination_mode: 'pm_led',
      },
      actor,
    );
    this.db.update('projects', project.id, { kind: 'studio', studio: JSON.stringify(studio) });
    const roles = new Set((studio.pipeline ?? DEFAULT_PIPELINE).flatMap((s) => [s.role, s.reviewer].filter(Boolean) as string[]));
    for (const r of STUDIO_ROLES) {
      if (!r.is_pm && !roles.has(r.slug)) continue;
      this.core.agents.create(project.id, { name: r.name, slug: r.slug, role: r.role, is_pm: r.is_pm, account_id: input.account_id ?? null, instructions: r.instructions, tool_profile: r.tool_profile ?? 'standard', max_turns: 120 }, actor);
    }
    for (const [slug, d] of Object.entries(input.docs ?? {})) this.core.knowledge.upsertDoc(project.id, slugify(slug, 40), d.title, d.body, actor);
    this.writePipelineDoc(project.id, actor);
    this.core.activity(project.id, actor, 'studio.channel_created', `Channel ${project.name} created with a ${roles.size}-role crew`, { type: 'project', id: project.id });
    return this.core.projects.get(project.id);
  }

  episodeDir(project: Project, code: string, title: string): string {
    return this.config(project).episodeDir.replace('{code}', code).replace('{slug}', slugify(title, 32));
  }

  nextEpisodeCode(projectId: string): string {
    const epics = this.db.all<{ title: string }>("SELECT title FROM tasks WHERE project_id = ? AND kind = 'epic'", projectId);
    let max = 0;
    for (const e of epics) {
      const m = /^EP(\d+)\b/i.exec(e.title);
      if (m) max = Math.max(max, Number(m[1]));
    }
    return `EP${String(max + 1).padStart(2, '0')}`;
  }

  createEpisode(projectId: string, input: CreateEpisodeInput, actor = 'owner'): Episode {
    const project = this.core.projects.get(projectId);
    if (project.kind !== 'studio') throw badRequest(`${project.name} is not a studio project`);
    const title = input.title?.trim();
    if (!title) throw badRequest('Episode title is required');
    const code = (input.code?.trim() || this.nextEpisodeCode(project.id)).toUpperCase();
    if (!/^[A-Z0-9][A-Z0-9_-]{0,15}$/.test(code)) throw badRequest('Episode code must be letters/digits, e.g. EP05');
    const c = this.config(project);
    let stages = c.pipeline;
    if (input.start_stage) {
      const i = stages.findIndex((s) => s.key.toLowerCase() === input.start_stage!.toLowerCase());
      if (i < 0) throw badRequest(`Unknown stage ${input.start_stage}. Stages: ${stages.map((s) => s.key).join(', ')}`);
      stages = stages.slice(i);
    }
    const dir = this.episodeDir(project, code, title);
    const agentFor = (slug: string | undefined) => {
      if (!slug) return undefined;
      const a = this.core.agents.resolve(project.id, slug);
      return a?.enabled ? a : undefined;
    };
    const epic = this.db.tx(() => {
      const epic = this.core.tasks.create(
        project.id,
        {
          title: `${code} ${title}`,
          kind: 'epic',
          priority: input.priority,
          description: `Episode folder: \`${dir}\`\n\n${input.brief?.trim() || '_No brief yet._'}\n\nStages: ${stages.map((s) => `${s.key}${s.gate ? ' ✋' : ''}`).join(' → ')}`,
        },
        actor,
      );
      let prev: Task | undefined;
      for (const st of stages) {
        const who = agentFor(st.role);
        const rev = agentFor(st.reviewer);
        const t = this.core.tasks.create(
          project.id,
          {
            title: `${code} · ${st.key} ${st.title}`,
            kind: 'task',
            parent: epic.key,
            priority: input.priority,
            description: `${st.description.replaceAll('{dir}', dir)}\n\nEpisode: ${code} "${title}". Folder: \`${dir}\`. Read the channel docs (bible, style guide, pipeline) before you start.${st.gate ? '\n\n✋ **Gated stage:** the owner reviews this output before it completes. Register previews with register_media so they can watch them.' : ''}`,
            acceptance_criteria: st.acceptance.replaceAll('{dir}', dir),
            assignee: who ? `@${who.slug}` : undefined,
            reviewer: rev && rev.id !== who?.id ? `@${rev.slug}` : undefined,
            depends_on: prev ? [prev.key] : undefined,
          },
          actor,
        );
        this.db.update('tasks', t.id, { stage: st.key, gate: st.gate ? 1 : 0 });
        prev = t;
      }
      return epic;
    });
    this.core.activity(project.id, actor, 'studio.episode_created', `Episode ${code} "${title}" created (${stages.length} stages)`, { type: 'task', id: epic.id });
    this.core.bus.change({ topic: 'tasks', projectId: project.id });
    this.core.bus.kick();
    return this.episode(epic.id);
  }

  episode(epicId: string): Episode {
    const epic = this.core.tasks.get(epicId);
    if (epic.kind !== 'epic') throw badRequest(`${epic.key} is not an episode`);
    const project = this.core.projects.get(epic.project_id);
    const children = this.core.tasks.list(project.id, { parentId: epic.id, includeClosed: true }).sort((a, b) => a.number - b.number);
    const code = /^(\S+)/.exec(epic.title)?.[1] ?? epic.key;
    const counts = new Map(this.db.all<{ task_id: string; n: number }>(`SELECT task_id, COUNT(*) AS n FROM media WHERE project_id = ? AND task_id IS NOT NULL GROUP BY task_id`, project.id).map((r) => [r.task_id, r.n]));
    const gates = new Map(this.db.all<{ task_id: string; number: number }>("SELECT task_id, number FROM approvals WHERE project_id = ? AND kind = 'gate' AND status = 'pending'", project.id).map((r) => [r.task_id, r.number]));
    const stages = children.map((t) => ({ ...t, media_count: counts.get(t.id) ?? 0, pending_gate: gates.get(t.id) ?? null }));
    const open = stages.find((s) => !['done', 'cancelled'].includes(s.status));
    const dirMatch = /Episode folder: `([^`]+)`/.exec(epic.description);
    return {
      epic,
      code,
      dir: dirMatch?.[1] ?? this.episodeDir(project, code, epic.title.replace(/^\S+\s+/, '')),
      stages,
      current_stage: open?.stage ?? null,
      progress: { done: stages.filter((s) => s.status === 'done').length, total: stages.length },
      media_count: stages.reduce((n, s) => n + s.media_count, 0) + (counts.get(epic.id) ?? 0),
    };
  }

  episodes(projectId: string): Episode[] {
    const project = this.core.projects.get(projectId);
    return this.db
      .all<{ id: string }>("SELECT id FROM tasks WHERE project_id = ? AND kind = 'epic' AND status != 'cancelled' ORDER BY number DESC", project.id)
      .map((r) => this.episode(r.id));
  }

  // ---------------------------------------------------------------- gates

  /**
   * Called instead of the plain merge flow for gated stage tasks. The owner approves (or rejects
   * with notes) after watching the registered media; in full-auto mode the gate passes by itself
   * and the decision is logged for later review.
   */
  openGate(t: Task, actor: string, summary?: string) {
    const project = this.core.projects.get(t.project_id);
    const branch = t.branch ?? this.core.tasks.branchName(t);
    const c = this.config(project);
    if (actor === 'owner') {
      this.db.update('tasks', t.id, { merge_state: 'queued', branch, updated_at: nowIso() });
      this.core.runs.enqueueMerge(this.core.tasks.get(t.id));
      return;
    }
    if (c.gateMode === 'auto' && project.autonomy === 'autonomous') {
      this.core.knowledge.recordDecision(
        project.id,
        { title: `Gate ${t.stage ?? ''} passed automatically: ${t.title}`, context: summary ? truncate(summary, 4000) : `${t.key} finished its stage.`, decision: 'Auto-approved (full-auto mode). Review it later in the decision log and the episode media.', status: 'accepted', taskId: t.id },
        'system',
      );
      this.db.update('tasks', t.id, { merge_state: 'queued', branch, updated_at: nowIso() });
      this.core.runs.enqueueMerge(this.core.tasks.get(t.id));
      return;
    }
    const existing = this.db.get("SELECT id FROM approvals WHERE task_id = ? AND kind IN ('gate','merge') AND status = 'pending'", t.id);
    if (!existing) {
      const epic = this.core.tasks.find(t.parent_id);
      this.core.approvals.request(
        {
          projectId: project.id,
          agentId: null,
          taskId: t.id,
          kind: 'gate',
          title: `Gate ${t.stage ?? ''}: ${t.title}`,
          description: `${epic ? `**Episode:** ${epic.title}\n\n` : ''}Review this stage's output (the media below and branch \`${branch}\`). Approve to complete the stage and start the next one; reject with notes to send it back.${summary ? `\n\n**Summary from the crew:**\n${truncate(summary, 4000)}` : ''}`,
          payload: { stage: t.stage },
        },
        'system',
      );
    }
    this.db.update('tasks', t.id, { merge_state: 'pending_approval', branch, updated_at: nowIso() });
  }

  // ---------------------------------------------------------------- media

  registerMedia(run: Run, agent: Agent, input: { path: string; label?: string; kind?: MediaKind; task?: string; upload?: boolean; meta?: Record<string, unknown> }): Media {
    const project = this.core.projects.get(run.project_id);
    const workspace = (run.git?.workspace as string | undefined) ?? (run.payload?.workspace as string | undefined) ?? null;
    const rel = normalizeRelPath(input.path, workspace);
    const kind = input.kind ?? guessMediaKind(rel);
    if (!MEDIA_KINDS.includes(kind)) throw badRequest(`kind must be one of ${MEDIA_KINDS.join(', ')}`);
    const task = input.task ? this.core.tasks.resolve(project.id, input.task) : this.core.tasks.find(run.focus_task_id);
    if (project.workspace_mode === 'github') throw badRequest('Media upload needs runner mode: cloud sessions cannot hand files to the AgentOS runner. Commit small files and reference them instead.');
    // Re-registering the same file in the same run updates the entry instead of duplicating it.
    const dup = this.db.get<{ id: string }>("SELECT id FROM media WHERE run_id = ? AND rel_path = ? AND status = 'pending'", run.id, rel);
    const now = nowIso();
    const row = {
      task_id: task?.id ?? null,
      kind,
      label: (input.label?.trim() || path.basename(rel)).slice(0, 200),
      upload: input.upload === false ? 0 : 1,
      mime: mimeFor(rel),
      meta: JSON.stringify(input.meta ?? {}),
      updated_at: now,
    };
    let id: string;
    if (dup) {
      id = dup.id;
      this.db.update('media', id, row);
    } else {
      id = newId('med');
      this.db.insert('media', { id, project_id: project.id, run_id: run.id, agent_id: agent.id, rel_path: rel, status: 'pending', created_at: now, ...row });
      this.core.activity(project.id, `agent:${agent.id}`, 'media.registered', `${agent.name} registered ${kind} "${row.label}"${task ? ` for ${task.key}` : ''}`, { type: 'media', id }, { path: rel });
    }
    this.core.bus.change({ topic: 'media', projectId: project.id, id });
    return this.getMedia(id);
  }

  getMedia(id: string): Media {
    const r = this.db.get('SELECT * FROM media WHERE id = ?', id);
    if (!r) throw notFound('Media');
    return toMedia(r);
  }

  listMedia(filter: { projectId: string; taskIds?: string[]; kind?: MediaKind; limit?: number }): Media[] {
    const where = ['project_id = ?'];
    const params: any[] = [filter.projectId];
    if (filter.taskIds) {
      if (!filter.taskIds.length) return [];
      where.push(`task_id IN (${filter.taskIds.map(() => '?').join(',')})`);
      params.push(...filter.taskIds);
    }
    if (filter.kind) {
      where.push('kind = ?');
      params.push(filter.kind);
    }
    return this.db.all(`SELECT * FROM media WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`, ...params, Math.min(filter.limit ?? 200, 1000)).map(toMedia);
  }

  /** Media of a task and, for an episode epic, of all its stages. */
  mediaForTask(taskId: string): Media[] {
    const t = this.core.tasks.get(taskId);
    const ids = [t.id, ...(t.kind === 'epic' ? this.core.tasks.list(t.project_id, { parentId: t.id, includeClosed: true }).map((c) => c.id) : [])];
    return this.listMedia({ projectId: t.project_id, taskIds: ids });
  }

  /** What the runner should upload (or describe) for a finished run. */
  pendingForRun(runId: string, runnerId: string): { id: string; path: string; upload: boolean; maxBytes: number }[] {
    const run = this.core.runs.get(runId);
    if (run.runner_id && run.runner_id !== runnerId) throw forbidden('This run belongs to another runner');
    const project = this.core.projects.get(run.project_id);
    const maxBytes = this.config(project).maxUploadMb * 1024 * 1024;
    return this.db
      .all<{ id: string; rel_path: string; upload: number }>("SELECT id, rel_path, upload FROM media WHERE run_id = ? AND status = 'pending'", runId)
      .map((m) => ({ id: m.id, path: m.rel_path, upload: m.upload === 1, maxBytes }));
  }

  private assertRunner(m: Media, runnerId: string) {
    const run = m.run_id ? this.core.runs.get(m.run_id) : null;
    if (!run || (run.runner_id && run.runner_id !== runnerId)) throw forbidden('This media belongs to another runner');
  }

  mediaDir(projectId: string): string {
    const d = path.join(this.core.config.dataDir, 'media', projectId);
    fs.mkdirSync(d, { recursive: true });
    return d;
  }

  async storeUpload(id: string, runnerId: string, body: Readable, meta: { runnerPath?: string } = {}): Promise<Media> {
    const m = this.getMedia(id);
    this.assertRunner(m, runnerId);
    if (m.status !== 'pending') throw badRequest(`Media ${id} is already ${m.status}`);
    const project = this.core.projects.get(m.project_id);
    const max = this.config(project).maxUploadMb * 1024 * 1024;
    const file = path.join(this.mediaDir(m.project_id), `${m.id}${path.extname(m.rel_path).toLowerCase()}`);
    const tmp = `${file}.part`;
    const hash = crypto.createHash('sha256');
    let size = 0;
    body.on('data', (chunk: Buffer) => {
      size += chunk.length;
      hash.update(chunk);
      if (size > max) body.destroy(new Error(`File exceeds the ${this.config(project).maxUploadMb} MB upload limit`));
    });
    try {
      await pipeline(body, fs.createWriteStream(tmp));
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      this.markFailed(id, runnerId, `Upload failed: ${(e as Error).message}`);
      throw badRequest((e as Error).message);
    }
    fs.renameSync(tmp, file);
    this.db.update('media', id, { status: 'uploaded', status_detail: null, size, sha256: hash.digest('hex'), storage_path: file, runner_path: meta.runnerPath ?? null, updated_at: nowIso() });
    this.core.bus.change({ topic: 'media', projectId: m.project_id, id });
    return this.getMedia(id);
  }

  markLocal(id: string, runnerId: string, info: { size?: number; runnerPath?: string; detail?: string }): Media {
    const m = this.getMedia(id);
    this.assertRunner(m, runnerId);
    this.db.update('media', id, { status: 'local', status_detail: info.detail ?? null, size: info.size ?? null, runner_path: info.runnerPath ?? null, updated_at: nowIso() });
    this.core.bus.change({ topic: 'media', projectId: m.project_id, id });
    return this.getMedia(id);
  }

  markFailed(id: string, runnerId: string, detail: string): Media {
    const m = this.getMedia(id);
    this.assertRunner(m, runnerId);
    this.db.update('media', id, { status: 'failed', status_detail: truncate(detail, 1000), updated_at: nowIso() });
    this.core.bus.change({ topic: 'media', projectId: m.project_id, id });
    return this.getMedia(id);
  }

  /** Absolute path of an uploaded file (for streaming to the dashboard). */
  mediaFile(id: string): { path: string; mime: string; size: number } {
    const r = this.db.get<{ storage_path: string | null; mime: string | null; status: string }>('SELECT storage_path, mime, status FROM media WHERE id = ?', id);
    if (!r) throw notFound('Media');
    if (r.status !== 'uploaded' || !r.storage_path || !fs.existsSync(r.storage_path)) throw notFound('Media file');
    return { path: r.storage_path, mime: r.mime ?? 'application/octet-stream', size: fs.statSync(r.storage_path).size };
  }

  // ---------------------------------------------------------------- licenses

  logLicense(projectId: string, input: Omit<AssetLicense, 'id' | 'project_id' | 'logged_by' | 'created_at' | 'task_id'> & { task_id?: string | null }, actor: string): AssetLicense {
    for (const k of ['asset_path', 'title', 'source', 'license'] as const) if (!String(input[k] ?? '').trim()) throw badRequest(`${k} is required`);
    if (/^(unknown|none|n\/a|unlicensed|copyrighted|all rights reserved)$/i.test(input.license.trim())) {
      throw badRequest('Only licensed or royalty-free assets may be used. Pick another asset with a clear license (e.g. CC0, CC BY with attribution, a royalty-free library license you hold).');
    }
    const id = newId('lic');
    this.db.insert('asset_licenses', {
      id,
      project_id: projectId,
      task_id: input.task_id ?? null,
      asset_path: input.asset_path.trim(),
      kind: input.kind,
      title: input.title.trim(),
      author: input.author ?? null,
      source: input.source.trim(),
      source_url: input.source_url ?? null,
      license: input.license.trim(),
      license_url: input.license_url ?? null,
      attribution: input.attribution ?? null,
      logged_by: actor,
      created_at: nowIso(),
    });
    this.core.activity(projectId, actor, 'studio.license_logged', `License logged: ${input.title} (${input.license})`, { type: 'license', id });
    this.core.bus.change({ topic: 'media', projectId, id });
    return this.db.get('SELECT * FROM asset_licenses WHERE id = ?', id) as unknown as AssetLicense;
  }

  listLicenses(projectId: string, taskIds?: string[]): AssetLicense[] {
    if (taskIds) {
      if (!taskIds.length) return [];
      return this.db.all(`SELECT * FROM asset_licenses WHERE project_id = ? AND task_id IN (${taskIds.map(() => '?').join(',')}) ORDER BY created_at`, projectId, ...taskIds) as unknown as AssetLicense[];
    }
    return this.db.all('SELECT * FROM asset_licenses WHERE project_id = ? ORDER BY created_at DESC LIMIT 1000', projectId) as unknown as AssetLicense[];
  }
}
