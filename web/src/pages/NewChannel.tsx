import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Clapperboard } from 'lucide-react';
import { api, get, toast } from '../lib/api';
import { useAccounts, useRunners } from '../lib/queries';
import type { StageDef, StudioConfig } from '../lib/types';
import { Field } from '../components/ui';

/** Create an animation channel: a studio project with a production crew and its pipeline. */
export function NewChannelPage() {
  const nav = useNavigate();
  const accounts = useAccounts();
  const runners = useRunners();
  const presets = useQuery({ queryKey: ['studioPresets'], queryFn: () => get<{ roles: { slug: string; name: string; role: string }[]; pipeline: StageDef[]; config: StudioConfig }>('/api/studio/presets'), staleTime: Infinity });
  const [form, setForm] = useState({ name: '', key: '', description: '', repo_url: '', base_branch: 'main', runner_id: '', account_id: '', autonomy: 'autonomous', gateMode: 'manual', voice: 'af_heart', finalHeight: '1080', bible: '', style: '', pipeline: '' });
  const [busy, setBusy] = useState(false);
  const accs = (accounts.data ?? []).filter((a) => a.provider !== 'claude-cloud');

  const submit = async () => {
    setBusy(true);
    try {
      let pipeline: StageDef[] | undefined;
      if (form.pipeline.trim()) {
        try {
          pipeline = JSON.parse(form.pipeline);
        } catch {
          throw new Error('Pipeline must be valid JSON (an array of stages)');
        }
      }
      const docs: Record<string, { title: string; body: string }> = {};
      if (form.bible.trim()) docs.bible = { title: 'Channel bible', body: form.bible };
      if (form.style.trim()) docs['style-guide'] = { title: 'Style guide', body: form.style };
      const p = await api<any>('POST', '/api/studio/channels', {
        name: form.name,
        key: form.key || undefined,
        description: form.description,
        repo_url: form.repo_url || null,
        base_branch: form.base_branch || 'main',
        runner_id: form.runner_id || undefined,
        account_id: form.account_id || accs[0]?.id || null,
        autonomy: form.autonomy,
        studio: { gateMode: form.gateMode, tts: { voice: form.voice }, render: { finalHeight: Number(form.finalHeight) }, ...(pipeline ? { pipeline } : {}) },
        docs,
      });
      toast(`Channel ${p.name} created`, 'success');
      nav(`/p/${p.slug}/episodes`);
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });
  return (
    <div className="mx-auto max-w-3xl px-6 py-6">
      <h1 className="flex items-center gap-2 text-xl font-semibold">
        <Clapperboard className="size-5" /> New channel
      </h1>
      <p className="mb-6 text-sm text-zinc-500">An animation channel gets a production crew ({presets.data?.roles.map((r) => r.name).join(', ') ?? 'Producer, Writer, …'}) and a pipeline with approval gates. Agents run on a runner so they can render, synthesize voices and upload previews.</p>

      <div className="card mb-6 space-y-4 p-5">
        <div className="grid gap-4 sm:grid-cols-[1fr_8rem]">
          <Field label="Channel name">
            <input className="input" value={form.name} onChange={set('name')} autoFocus placeholder="e.g. MoonaLab" />
          </Field>
          <Field label="Task key" hint="e.g. ML">
            <input className="input uppercase" value={form.key} onChange={(e) => setForm({ ...form, key: e.target.value.toUpperCase() })} placeholder="auto" maxLength={10} />
          </Field>
        </div>
        <Field label="What the channel is" hint="Audience, format, length, language. The Producer refines it into the brief.">
          <textarea className="input min-h-20" value={form.description} onChange={set('description')} placeholder="English animated science explainers, 6–12 minutes, hosted by the robot Moona." />
        </Field>
        <div className="grid gap-4 sm:grid-cols-[1fr_10rem]">
          <Field label="Channel repository" hint="Git URL or a path on the runner (scenes, character library, episodes). Leave empty to start a fresh repository.">
            <input className="input font-mono text-xs" value={form.repo_url} onChange={set('repo_url')} placeholder="C:\\Studio\\MoonaLab or git@github.com:you/moonalab.git" />
          </Field>
          <Field label="Base branch">
            <input className="input" value={form.base_branch} onChange={set('base_branch')} />
          </Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Runner" hint="The machine with your render setup.">
            <select className="input" value={form.runner_id} onChange={set('runner_id')}>
              <option value="">Default</option>
              {runners.data?.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Claude account for the crew">
            <select className="input" value={form.account_id} onChange={set('account_id')}>
              {!accs.length && <option value="">Add an account first</option>}
              {accs.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name} ({a.provider})
                </option>
              ))}
            </select>
          </Field>
        </div>
        <div className="grid gap-4 sm:grid-cols-4">
          <Field label="Autonomy">
            <select className="input" value={form.autonomy} onChange={set('autonomy')}>
              <option value="autonomous">Autonomous</option>
              <option value="supervised">Supervised</option>
              <option value="paused">Paused</option>
            </select>
          </Field>
          <Field label="Gates">
            <select className="input" value={form.gateMode} onChange={set('gateMode')}>
              <option value="manual">I approve each gate</option>
              <option value="auto">Full auto (logged)</option>
            </select>
          </Field>
          <Field label="Voice (Kokoro)">
            <input className="input" value={form.voice} onChange={set('voice')} />
          </Field>
          <Field label="Final render">
            <select className="input" value={form.finalHeight} onChange={set('finalHeight')}>
              <option value="1080">1080p</option>
              <option value="2160">4K</option>
            </select>
          </Field>
        </div>
      </div>

      <div className="card mb-6 space-y-4 p-5">
        <Field label="Channel bible (optional)" hint="Markdown: audience, tone, language, host and characters, world, catchphrases, banned tropes. Saved as the “bible” doc.">
          <textarea className="input min-h-32 font-mono text-xs" value={form.bible} onChange={set('bible')} />
        </Field>
        <Field label="Style guide (optional)" hint="Visual style, palette, fonts, character design rules. Saved as the “style-guide” doc.">
          <textarea className="input min-h-24 font-mono text-xs" value={form.style} onChange={set('style')} />
        </Field>
        <Field label="Pipeline (optional JSON)" hint={`Leave empty for the default ${presets.data?.pipeline.length ?? 9}-stage pipeline. Each stage: {"key","title","role","reviewer?","gate","description","acceptance"}; role is a crew handle (${presets.data?.roles.map((r) => r.slug).join(', ') ?? ''}).`}>
          <textarea className="input min-h-24 font-mono text-xs" value={form.pipeline} onChange={set('pipeline')} placeholder={presets.data ? JSON.stringify(presets.data.pipeline.slice(0, 1), null, 1) : ''} />
        </Field>
      </div>

      <div className="flex justify-end gap-2">
        <button className="btn" onClick={() => nav(-1)}>
          Cancel
        </button>
        <button className="btn btn-primary" disabled={busy || !form.name.trim()} onClick={submit}>
          Create channel
        </button>
      </div>
    </div>
  );
}
