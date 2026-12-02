import { useState } from 'react';
import clsx from 'clsx';
import { Clapperboard, Plus, Hand, ChevronDown, ChevronRight, Film, Scale, Zap } from 'lucide-react';
import { api, useAction } from '../../lib/api';
import { useEpisodes, useLicenses, useStudioConfig } from '../../lib/queries';
import type { Episode } from '../../lib/types';
import { Badge, Empty, Field, Loading, Modal, SectionTitle } from '../../components/ui';
import { MediaGallery } from '../../components/Media';
import { useProjectCtx } from './ProjectLayout';

const STAGE_TONE: Record<string, string> = {
  done: 'bg-emerald-500 text-white dark:bg-emerald-500/80',
  in_review: 'bg-sky-500 text-white dark:bg-sky-500/80',
  in_progress: 'bg-accent-500 text-white dark:bg-accent-500/80',
  blocked: 'bg-red-500 text-white',
  todo: 'bg-zinc-200 text-zinc-600 dark:bg-white/[0.08] dark:text-zinc-300',
  backlog: 'bg-zinc-100 text-zinc-400 dark:bg-white/[0.04] dark:text-zinc-500',
  cancelled: 'bg-zinc-100 text-zinc-400 line-through dark:bg-white/[0.04]',
};

export function EpisodesPage() {
  const { project } = useProjectCtx();
  const episodes = useEpisodes(project.id);
  const config = useStudioConfig(project.id);
  const [creating, setCreating] = useState(false);
  const setGateMode = useAction((gateMode: 'manual' | 'auto') => api('PATCH', `/api/projects/${project.id}/studio`, { gateMode }), {
    success: (c: any) => (c.gateMode === 'auto' ? 'Full auto: gates pass by themselves while the project is autonomous; decisions are logged.' : 'Gates now wait for your approval.'),
  });

  if (episodes.isLoading) return <Loading />;
  const list = episodes.data ?? [];
  const auto = config.data?.gateMode === 'auto';
  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 py-5 md:px-6">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1 basis-full sm:basis-0">
          <h2 className="text-base font-semibold">Episodes</h2>
          <p className="text-sm text-zinc-500">Each episode runs through the channel pipeline. ✋ marks a gate where you watch the output and approve or send it back.</p>
        </div>
        <div className="flex rounded-xl border border-zinc-200 bg-zinc-100/80 p-1 text-xs dark:border-white/[0.06] dark:bg-white/[0.03]">
          {(['manual', 'auto'] as const).map((m) => (
            <button
              key={m}
              disabled={setGateMode.isPending}
              onClick={() => config.data?.gateMode !== m && setGateMode.mutate(m)}
              title={m === 'manual' ? 'You approve every gated stage' : 'Gates pass automatically while the project is autonomous; every decision is logged for later review'}
              className={clsx('flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition', config.data?.gateMode === m ? 'bg-white text-zinc-900 shadow-sm dark:bg-white/[0.08] dark:text-white' : 'text-zinc-500 hover:text-zinc-800 dark:hover:text-zinc-200')}
            >
              {m === 'manual' ? <Hand className="size-3.5" /> : <Zap className="size-3.5" />} {m === 'manual' ? 'Gates: I approve' : 'Full auto'}
            </button>
          ))}
        </div>
        <button className="btn btn-primary btn-sm" onClick={() => setCreating(true)}>
          <Plus className="size-3.5" /> New episode
        </button>
      </div>
      {auto && project.autonomy !== 'autonomous' && <div className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-400/10 dark:text-amber-300">Full auto only applies while the project is Autonomous. It is {project.autonomy} now, so gates still wait for you.</div>}

      {!list.length ? (
        <Empty icon={<Clapperboard className="size-6" />} title="No episodes yet" action={<button className="btn btn-primary btn-sm" onClick={() => setCreating(true)}>Create the first episode</button>}>
          Create an episode from an idea or an existing outline. The crew picks up the first stage right away.
        </Empty>
      ) : (
        <div className="space-y-3">
          {list.map((ep) => (
            <EpisodeCard key={ep.epic.id} ep={ep} />
          ))}
        </div>
      )}

      <Licenses />
      <NewEpisodeModal open={creating} onClose={() => setCreating(false)} stages={config.data?.pipeline.map((s) => s.key) ?? []} />
    </div>
  );
}

function EpisodeCard({ ep }: { ep: Episode }) {
  const { openTask, agent } = useProjectCtx();
  const [open, setOpen] = useState(false);
  const title = ep.epic.title.replace(/^\S+\s+/, '');
  const waiting = ep.stages.filter((s) => s.pending_gate);
  const pct = ep.progress.total ? Math.round((ep.progress.done / ep.progress.total) * 100) : 0;
  return (
    <div className="card p-4">
      <div className="flex flex-wrap items-start gap-3">
        <button className="mt-0.5 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200" onClick={() => setOpen((x) => !x)} aria-label={open ? 'Collapse' : 'Expand'}>
          {open ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone="violet">{ep.code}</Badge>
            <button className="truncate text-left text-sm font-semibold hover:underline" onClick={() => openTask(ep.epic.id)}>
              {title}
            </button>
            {waiting.length > 0 && <Badge tone="amber">✋ waiting for you: {waiting.map((s) => s.stage).join(', ')}</Badge>}
            {ep.progress.done === ep.progress.total && ep.progress.total > 0 && <Badge tone="emerald">complete</Badge>}
          </div>
          <div className="mt-0.5 font-mono text-[11px] text-zinc-400">{ep.dir}</div>
        </div>
        <div className="flex items-center gap-3 text-xs text-zinc-500">
          {ep.media_count > 0 && (
            <span className="flex items-center gap-1">
              <Film className="size-3.5" /> {ep.media_count}
            </span>
          )}
          <span>
            {ep.progress.done}/{ep.progress.total} · {pct}%
          </span>
        </div>
      </div>
      <div className="mt-3 flex flex-wrap gap-1.5">
        {ep.stages.map((s) => {
          const who = agent(s.assignee_id);
          return (
            <button
              key={s.id}
              onClick={() => openTask(s.id)}
              title={`${s.key} ${s.title}\n${s.status.replace('_', ' ')}${who ? ` · ${who.name}` : ''}${s.pending_gate ? `\nGate #${s.pending_gate} waiting for you` : ''}`}
              className={clsx('flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition hover:opacity-85', STAGE_TONE[s.status] ?? STAGE_TONE.todo, s.pending_gate && 'ring-2 ring-amber-400 ring-offset-1 ring-offset-white dark:ring-offset-ink-900')}
            >
              {s.gate && <Hand className="size-3" />}
              {s.stage ?? s.key}
              {s.media_count > 0 && <Film className="size-3 opacity-80" />}
            </button>
          );
        })}
      </div>
      {open && (
        <div className="mt-4 border-t border-zinc-100 pt-4 dark:border-white/[0.05]">
          <MediaGallery taskId={ep.epic.id} empty="No previews or renders registered yet." />
        </div>
      )}
    </div>
  );
}

function NewEpisodeModal({ open, onClose, stages }: { open: boolean; onClose: () => void; stages: string[] }) {
  const { project, openTask } = useProjectCtx();
  const [form, setForm] = useState({ title: '', code: '', brief: '', start_stage: '' });
  const create = useAction(
    () => api<Episode>('POST', `/api/projects/${project.id}/episodes`, { title: form.title, code: form.code || undefined, brief: form.brief || undefined, start_stage: form.start_stage || undefined }),
    {
      success: (ep: Episode) => `${ep.code} created with ${ep.stages.length} stages`,
      onSuccess: (ep: Episode) => {
        onClose();
        setForm({ title: '', code: '', brief: '', start_stage: '' });
        openTask(ep.epic.id);
      },
    },
  );
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New episode"
      footer={
        <>
          <button className="btn btn-sm" onClick={onClose}>
            Cancel
          </button>
          <button className="btn btn-primary btn-sm" disabled={!form.title.trim() || create.isPending} onClick={() => create.mutate()}>
            Create episode
          </button>
        </>
      }
    >
      <div className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-[1fr_7rem]">
          <Field label="Title">
            <input className="input" autoFocus value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. Goosebumps Have a Second Job" />
          </Field>
          <Field label="Code" hint="auto">
            <input className="input uppercase" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value.toUpperCase() })} placeholder="EP05" maxLength={16} />
          </Field>
        </div>
        <Field label="Brief or outline" hint="Paste the idea, notes or an existing outline. The crew reads it as the episode brief.">
          <textarea className="input min-h-36 font-mono text-xs" value={form.brief} onChange={(e) => setForm({ ...form, brief: e.target.value })} />
        </Field>
        <Field label="Start at stage" hint="Skip stages you already have, e.g. start at the script stage when the outline is approved.">
          <select className="input" value={form.start_stage} onChange={(e) => setForm({ ...form, start_stage: e.target.value })}>
            <option value="">First stage</option>
            {stages.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
        </Field>
      </div>
    </Modal>
  );
}

function Licenses() {
  const { project } = useProjectCtx();
  const q = useLicenses(project.id);
  const list = q.data ?? [];
  return (
    <section>
      <SectionTitle>
        <span className="flex items-center gap-1.5">
          <Scale className="size-3.5" /> Asset licenses
        </span>
      </SectionTitle>
      {!list.length ? (
        <p className="text-xs text-zinc-500">No third-party assets logged yet. Agents must log every music track, sound effect, font or image with its license before using it.</p>
      ) : (
        <div className="card overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="text-zinc-500">
              <tr className="border-b border-zinc-100 dark:border-white/[0.05]">
                <th className="px-3 py-2 font-medium">Asset</th>
                <th className="px-3 py-2 font-medium">Kind</th>
                <th className="px-3 py-2 font-medium">Source</th>
                <th className="px-3 py-2 font-medium">License</th>
                <th className="px-3 py-2 font-medium">Attribution</th>
              </tr>
            </thead>
            <tbody>
              {list.map((l) => (
                <tr key={l.id} className="border-b border-zinc-50 last:border-0 dark:border-white/[0.03]">
                  <td className="px-3 py-2">
                    <div className="font-medium">{l.title}</div>
                    <div className="font-mono text-[10.5px] text-zinc-400">{l.asset_path}</div>
                  </td>
                  <td className="px-3 py-2">{l.kind}</td>
                  <td className="px-3 py-2">{l.source_url ? <a className="underline" href={l.source_url} target="_blank" rel="noreferrer">{l.source}</a> : l.source}</td>
                  <td className="px-3 py-2">{l.license_url ? <a className="underline" href={l.license_url} target="_blank" rel="noreferrer">{l.license}</a> : l.license}</td>
                  <td className="px-3 py-2 text-zinc-500">{l.attribution ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
