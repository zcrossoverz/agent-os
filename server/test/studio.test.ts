import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import type { Core } from '../src/core/core.js';
import { Scheduler } from '../src/orchestrator/scheduler.js';
import { buildSystemPrompt } from '../src/orchestrator/prompts.js';
import { normalizeRelPath, type StageDef } from '../src/services/studio.js';
import { studioEnv } from '../src/runner/runner.js';
import { memoryCore, startTestServer, waitFor } from './helpers.js';

const PIPE: StageDef[] = [
  { key: 'P1', title: 'Script', role: 'writer', reviewer: 'factcheck', gate: false, description: 'Write {dir}/script.md', acceptance: 'script.md exists' },
  { key: 'P2', title: 'Preview', role: 'editor', gate: true, description: 'Render {dir}/render/preview.mp4', acceptance: 'preview registered' },
];

function channel(core: Core, opts: { gateMode?: 'manual' | 'auto'; autonomy?: 'autonomous' | 'supervised' } = {}) {
  core.runners.ensureLocal();
  core.runners.heartbeat(core.runners.get('rnr_local'), { info: {}, accounts: [], activeRunIds: [] });
  const acc = core.accounts.create({ name: 'A', provider: 'mock', max_concurrent_runs: 8 });
  const p = core.studio.createChannel({ name: 'MoonaLab', key: 'ML', account_id: acc.id, autonomy: opts.autonomy, studio: { pipeline: PIPE, gateMode: opts.gateMode ?? 'manual' }, docs: { bible: { title: 'Channel bible', body: '# MoonaLab\nHost: Moona the robot.' } } });
  return { project: p, acc };
}

describe('studio channels and episodes', () => {
  it('creates a studio channel with a crew for the pipeline roles and its docs', () => {
    const core = memoryCore();
    const { project } = channel(core);
    expect(project.kind).toBe('studio');
    const slugs = core.agents.list(project.id).map((a) => a.slug).sort();
    expect(slugs).toEqual(['editor', 'factcheck', 'producer', 'writer']);
    expect(core.agents.pm(project.id)?.slug).toBe('producer');
    expect(core.agents.resolve(project.id, 'factcheck')?.tool_profile).toBe('readonly');
    const docs = core.knowledge.listDocs(project.id).map((d) => d.slug);
    expect(docs).toEqual(expect.arrayContaining(['bible', 'pipeline', 'brief']));
    expect(core.knowledge.getDoc(project.id, 'pipeline').body).toContain('**P2** Preview');
  });

  it('creates an episode: an epic with chained stage tasks, gates and assignees', () => {
    const core = memoryCore();
    const { project } = channel(core);
    const ep = core.studio.createEpisode(project.id, { title: 'Goosebumps Have a Second Job', code: 'EP05', brief: 'Outline exists.' });
    expect(ep.code).toBe('EP05');
    expect(ep.dir).toBe('episodes/EP05-goosebumps-have-a-second-job');
    expect(ep.stages.map((s) => [s.stage, s.gate, s.status])).toEqual([
      ['P1', false, 'todo'],
      ['P2', true, 'todo'],
    ]);
    expect(core.agents.find(ep.stages[0].assignee_id)?.slug).toBe('writer');
    expect(core.agents.find(ep.stages[0].reviewer_id)?.slug).toBe('factcheck');
    expect(ep.stages[1].depends_on).toEqual([ep.stages[0].id]);
    expect(ep.stages[0].description).toContain('episodes/EP05-goosebumps-have-a-second-job/script.md');
    // Next code is derived; start_stage skips earlier stages.
    const next = core.studio.createEpisode(project.id, { title: 'Why Cats Purr', start_stage: 'P2' });
    expect(next.code).toBe('EP06');
    expect(next.stages.map((s) => s.stage)).toEqual(['P2']);
    expect(core.studio.episodes(project.id).map((e) => e.code)).toEqual(['EP06', 'EP05']);
  });

  it('adds the studio manual to agent prompts', () => {
    const core = memoryCore();
    const { project } = channel(core);
    const prompt = buildSystemPrompt(core, core.agents.resolve(project.id, 'editor')!, project);
    expect(prompt).toContain('animation channel "MoonaLab"');
    expect(prompt).toContain('register_media');
    expect(prompt).toContain('tts --lines voice/lines.json');
    expect(prompt).toContain('draw backgrounds, props and characters as SVG');
  });
});

describe('studio gates', () => {
  const submitAndReview = (core: Core, projectId: string, taskId: string) => {
    const editor = core.agents.resolve(projectId, 'editor')!;
    const pm = core.agents.pm(projectId)!;
    core.tasks.start(taskId, `agent:${editor.id}`);
    core.tasks.submitForReview(taskId, 'Preview rendered: 5:42, 540p.', `agent:${editor.id}`);
    return core.tasks.review(taskId, 'approve', 'Looks right.', `agent:${pm.id}`);
  };

  it('manual mode: the owner approves the stage from a gate approval', () => {
    const core = memoryCore();
    const { project } = channel(core);
    const ep = core.studio.createEpisode(project.id, { title: 'Goosebumps', code: 'EP05' });
    const p2 = ep.stages[1];
    core.tasks.update(ep.stages[0].id, { status: 'done' }, 'owner');
    const t = submitAndReview(core, project.id, p2.id);
    expect(t.merge_state).toBe('pending_approval');
    const gate = core.approvals.list({ projectId: project.id, status: 'pending' }).find((a) => a.kind === 'gate')!;
    expect(gate.title).toBe('Gate: EP05 · P2 Preview');
    expect(gate.description).toContain('Preview rendered: 5:42');
    expect(core.studio.episode(ep.epic.id).stages[1].pending_gate).toBe(gate.number);

    core.approvals.decide(gate.id, 'approved', 'Ship it', 'owner');
    expect(core.tasks.get(p2.id).merge_state).toBe('queued');
    expect(core.knowledge.listDecisions(project.id).some((d) => d.title.includes('Gate: EP05 · P2') && d.decision.includes('Ship it'))).toBe(true);
  });

  it('manual mode: rejecting the gate sends the stage back with the notes', () => {
    const core = memoryCore();
    const { project } = channel(core);
    const ep = core.studio.createEpisode(project.id, { title: 'Goosebumps', code: 'EP05' });
    core.tasks.update(ep.stages[0].id, { status: 'done' }, 'owner');
    submitAndReview(core, project.id, ep.stages[1].id);
    const gate = core.approvals.list({ projectId: project.id, status: 'pending' }).find((a) => a.kind === 'gate')!;
    core.approvals.decide(gate.id, 'rejected', 'Moona is off-model in scene 3', 'owner');
    expect(core.tasks.get(ep.stages[1].id)).toMatchObject({ status: 'in_progress', merge_state: null });
    const editor = core.agents.resolve(project.id, 'editor')!;
    const inbox = core.messaging.pendingInbox(editor.id, true);
    expect(inbox.some((i) => i.type === 'changes_requested' && i.summary.includes('off-model in scene 3'))).toBe(true);
  });

  it('full-auto mode: gates pass by themselves and the decision is logged', () => {
    const core = memoryCore();
    const { project } = channel(core, { gateMode: 'auto' });
    const ep = core.studio.createEpisode(project.id, { title: 'Goosebumps', code: 'EP05' });
    core.tasks.update(ep.stages[0].id, { status: 'done' }, 'owner');
    const t = submitAndReview(core, project.id, ep.stages[1].id);
    expect(t.merge_state).toBe('queued');
    expect(core.approvals.list({ projectId: project.id, status: 'pending' }).filter((a) => a.kind === 'gate')).toHaveLength(0);
    expect(core.knowledge.listDecisions(project.id).some((d) => /passed automatically/.test(d.title))).toBe(true);
  });

  it('full-auto mode still stops at gates while the project is supervised', () => {
    const core = memoryCore();
    const { project } = channel(core, { gateMode: 'auto' });
    core.projects.update(project.id, { autonomy: 'supervised' });
    const ep = core.studio.createEpisode(project.id, { title: 'Goosebumps', code: 'EP05' });
    core.tasks.update(ep.stages[0].id, { status: 'done' }, 'owner');
    submitAndReview(core, project.id, ep.stages[1].id);
    expect(core.approvals.list({ projectId: project.id, status: 'pending' }).some((a) => a.kind === 'gate')).toBe(true);
  });
});

describe('studio media and licenses', () => {
  it('normalizes media paths and refuses paths outside the worktree', () => {
    expect(normalizeRelPath('./episodes/EP05/render/p.mp4')).toBe('episodes/EP05/render/p.mp4');
    expect(normalizeRelPath('C:\\agentos\\wt\\ml\\editor\\episodes\\p.mp4', 'C:\\agentos\\wt\\ml\\editor')).toBe('episodes/p.mp4');
    expect(normalizeRelPath('/data/wt/editor/out/a.wav', '/data/wt/editor')).toBe('out/a.wav');
    expect(() => normalizeRelPath('../other/secret.txt')).toThrow(/inside your worktree/);
    expect(() => normalizeRelPath('/etc/passwd', '/data/wt/editor')).toThrow(/relative/);
    expect(() => normalizeRelPath('.git/config')).toThrow(/\.git/);
  });

  it('refuses assets without a clear license', () => {
    const core = memoryCore();
    const { project } = channel(core);
    expect(() => core.studio.logLicense(project.id, { asset_path: 'sfx/a.wav', kind: 'sfx', title: 'Pop', source: 'somewhere', license: 'unknown', author: null, source_url: null, license_url: null, attribution: null }, 'owner')).toThrow(/licensed or royalty-free/);
    const l = core.studio.logLicense(project.id, { asset_path: 'sfx/pop.wav', kind: 'sfx', title: 'Pop', source: 'Freesound', license: 'CC0 1.0', author: 'someone', source_url: 'https://freesound.org/s/1', license_url: null, attribution: null }, 'owner');
    expect(core.studio.listLicenses(project.id).map((x) => x.id)).toEqual([l.id]);
  });

  it('passes studio defaults and runner-local studio variables to agents', () => {
    process.env.AGENTOS_STUDIO_PYTHON = 'C:/Python311/python.exe';
    process.env.MY_TTS_KEY = 'k';
    process.env.AGENTOS_STUDIO_ENV = 'MY_TTS_KEY';
    try {
      const env = studioEnv({ tts: { provider: 'kokoro', voice: 'af_heart', speed: 1.05 }, loudness: { integratedLufs: -14 } });
      expect(env).toMatchObject({ AGENTOS_STUDIO_TTS_PROVIDER: 'kokoro', AGENTOS_STUDIO_VOICE: 'af_heart', AGENTOS_STUDIO_SPEED: '1.05', AGENTOS_STUDIO_LUFS: '-14', AGENTOS_STUDIO_PYTHON: 'C:/Python311/python.exe', MY_TTS_KEY: 'k' });
      expect(env.AGENTOS_STUDIO_ENV).toBeUndefined();
    } finally {
      delete process.env.AGENTOS_STUDIO_PYTHON;
      delete process.env.MY_TTS_KEY;
      delete process.env.AGENTOS_STUDIO_ENV;
    }
  });

  it('stores an upload from the run\u2019s runner only, and enforces the size limit', async () => {
    const core = memoryCore();
    const { project } = channel(core);
    core.studio.updateConfig(project.id, { maxUploadMb: 1 });
    const ep = core.studio.createEpisode(project.id, { title: 'Goosebumps', code: 'EP05' });
    const scheduler = new Scheduler(core);
    scheduler.tick();
    const run = core.runs.activeRunFor(core.agents.resolve(project.id, 'writer')!.id)!;
    core.db.update('runs', run.id, { runner_id: 'rnr_local' });
    const writer = core.agents.resolve(project.id, 'writer')!;
    const m = core.studio.registerMedia(core.runs.get(run.id), writer, { path: 'episodes/EP05/voice/voice.wav', label: 'Voice v1' });
    expect(m).toMatchObject({ kind: 'audio', status: 'pending', task_id: ep.stages[0].id });
    // Re-registering the same file in the same run does not duplicate it.
    expect(core.studio.registerMedia(core.runs.get(run.id), writer, { path: 'episodes/EP05/voice/voice.wav', label: 'Voice v2' }).id).toBe(m.id);
    expect(core.studio.pendingForRun(run.id, 'rnr_local')).toEqual([{ id: m.id, path: 'episodes/EP05/voice/voice.wav', upload: true, maxBytes: 1024 * 1024 }]);
    expect(() => core.studio.pendingForRun(run.id, 'rnr_other')).toThrow(/another runner/);
    await expect(core.studio.storeUpload(m.id, 'rnr_other', Readable.from([Buffer.from('x')]))).rejects.toThrow(/another runner/);

    const stored = await core.studio.storeUpload(m.id, 'rnr_local', Readable.from([Buffer.from('RIFF....WAVE')]));
    expect(stored).toMatchObject({ status: 'uploaded', size: 12, label: 'Voice v2' });
    expect(fs.readFileSync(core.studio.mediaFile(m.id).path, 'utf8')).toBe('RIFF....WAVE');
    expect(core.studio.mediaForTask(ep.epic.id).map((x) => x.id)).toEqual([m.id]);

    const big = core.studio.registerMedia(core.runs.get(run.id), writer, { path: 'render/final.mp4' });
    await expect(core.studio.storeUpload(big.id, 'rnr_local', Readable.from([Buffer.alloc(1024 * 1024 + 10)]))).rejects.toThrow(/upload limit/);
    expect(core.studio.getMedia(big.id).status).toBe('failed');
  });
});

describe('studio end to end (mock crew, real runner, git, MCP and uploads)', () => {
  let srv: Awaited<ReturnType<typeof startTestServer>> | null = null;
  afterAll(async () => {
    await srv?.close();
  });

  it('runs an episode through a gated stage; media is uploaded and playable with range requests', async () => {
    srv = await startTestServer();
    const { core, url } = srv;
    const api = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}) => {
      const res = await fetch(`${url}${p}`, { method, headers: { 'content-type': 'application/json', 'x-agentos': '1', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, data: text && res.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text, headers: res.headers };
    };
    await waitFor(() => core.runners.get('rnr_local').status === 'online', 10000, 'runner online');
    const acc = (await api('POST', '/api/accounts', { name: 'Mock', provider: 'mock', max_concurrent_runs: 4 })).data;
    const presets = (await api('GET', '/api/studio/presets')).data;
    expect(presets.roles.map((r: any) => r.slug)).toContain('artist');
    const ch = (await api('POST', '/api/studio/channels', { name: 'MoonaLab', key: 'ML', account_id: acc.id, studio: { pipeline: PIPE } })).data;
    expect(ch.kind).toBe('studio');
    const ep = (await api('POST', `/api/projects/${ch.id}/episodes`, { title: 'Goosebumps Have a Second Job', code: 'EP05' })).data;
    expect(ep.stages).toHaveLength(2);

    // P1 (no gate) runs, is reviewed by the fact checker and merges; P2 then runs and stops at the gate.
    const gate = await waitFor(() => core.approvals.list({ projectId: ch.id, status: 'pending' }).find((a) => a.kind === 'gate'), 45000, 'gate approval');
    expect(core.tasks.get(ep.stages[0].id).status).toBe('done');
    const media = await waitFor(() => {
      const m = core.studio.mediaForTask(ep.epic.id);
      return m.length === 2 && m.every((x) => x.status === 'uploaded') ? m : null;
    }, 20000, 'uploaded media');
    const p2media = media.find((m) => m.task_id === ep.stages[1].id)!;
    expect(p2media.rel_path).toMatch(/^out\/ml-\d+-preview\.txt$/);

    const listed = (await api('GET', `/api/tasks/${ep.stages[1].id}/media`)).data;
    expect(listed.map((m: any) => m.id)).toEqual([p2media.id]);
    const full = await api('GET', `/api/media/${p2media.id}/file`);
    expect(full.status).toBe(200);
    expect(full.data).toContain('Preview of ML-');
    const part = await api('GET', `/api/media/${p2media.id}/file`, undefined, { range: 'bytes=0-6' });
    expect(part.status).toBe(206);
    expect(part.data).toBe('Preview');
    expect(part.headers.get('content-range')).toMatch(/^bytes 0-6\/\d+$/);

    // Runner endpoints are not reachable with a dashboard session or without a runner token.
    expect((await api('GET', `/api/runner/v1/runs/${p2media.run_id}/media`)).status).toBe(401);

    // Owner approves the gate → the stage merges and the episode completes.
    await api('POST', `/api/approvals/${gate.id}/decide`, { decision: 'approved', note: 'Good pacing' });
    await waitFor(() => core.tasks.get(ep.stages[1].id).status === 'done', 30000, 'P2 merged');
    const after = (await api('GET', `/api/episodes/${ep.epic.id}`)).data;
    expect(after.progress).toEqual({ done: 2, total: 2 });
    expect(fs.existsSync(path.join(srv.dataDir, 'media', ch.id))).toBe(true);
  }, 90000);
});
