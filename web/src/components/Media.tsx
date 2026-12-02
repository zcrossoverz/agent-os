import { useState } from 'react';
import clsx from 'clsx';
import { Download, FileText, Film, HardDrive, ImageIcon, Music, AlertTriangle, Loader2 } from 'lucide-react';
import { useTaskMedia } from '../lib/queries';
import type { Media } from '../lib/types';
import { RelTime } from './ui';

const ICON = { video: Film, audio: Music, image: ImageIcon, subtitle: FileText, document: FileText, other: FileText } as const;

export function fmtBytes(n: number | null | undefined): string {
  if (!n && n !== 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

/** One registered media file: plays inline when it was uploaded, explains where it is otherwise. */
export function MediaItem({ m, large }: { m: Media; large?: boolean }) {
  const [open, setOpen] = useState(large ?? false);
  const Icon = ICON[m.kind] ?? FileText;
  const src = `/api/media/${m.id}/file`;
  const uploaded = m.status === 'uploaded';
  return (
    <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white dark:border-white/[0.06] dark:bg-white/[0.02]">
      {uploaded && m.kind === 'video' && <video className="aspect-video w-full bg-black" src={src} controls preload="metadata" />}
      {uploaded && m.kind === 'image' && (
        <button className="block w-full bg-zinc-100 dark:bg-black/40" onClick={() => setOpen((x) => !x)}>
          <img src={src} alt={m.label} loading="lazy" className={clsx('mx-auto w-full object-contain', open ? 'max-h-[70vh]' : 'max-h-56')} />
        </button>
      )}
      {uploaded && m.kind === 'audio' && <audio className="w-full px-2 pt-2" src={src} controls preload="metadata" />}
      {!uploaded && (
        <div className="flex aspect-[5/2] items-center justify-center gap-2 bg-zinc-50 px-3 text-center text-xs text-zinc-500 dark:bg-black/30">
          {m.status === 'pending' && (
            <>
              <Loader2 className="size-4 animate-spin" /> Uploads when the agent's run ends
            </>
          )}
          {m.status === 'local' && (
            <>
              <HardDrive className="size-4 shrink-0" /> Kept on the runner{m.runner_path ? `: ${m.runner_path}` : ''}
            </>
          )}
          {m.status === 'failed' && (
            <>
              <AlertTriangle className="size-4 shrink-0 text-red-500" /> {m.status_detail ?? 'Upload failed'}
            </>
          )}
        </div>
      )}
      <div className="flex items-center gap-2 px-3 py-2 text-xs">
        <Icon className="size-3.5 shrink-0 text-zinc-400" />
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium text-zinc-800 dark:text-zinc-100" title={m.label}>
            {m.label}
          </div>
          <div className="truncate font-mono text-[10.5px] text-zinc-400" title={m.rel_path}>
            {m.rel_path}
          </div>
        </div>
        <span className="shrink-0 text-zinc-400">
          {fmtBytes(m.size)} · <RelTime iso={m.created_at} />
        </span>
        {uploaded && (
          <a href={`${src}?download=1`} className="shrink-0 rounded p-1 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:hover:bg-white/[0.06] dark:hover:text-white" title="Download">
            <Download className="size-3.5" />
          </a>
        )}
      </div>
    </div>
  );
}

/** Media registered for a task (or, for an episode epic, all of its stages). */
export function MediaGallery({ taskId, empty, limit }: { taskId: string; empty?: string; limit?: number }) {
  const q = useTaskMedia(taskId);
  if (q.isLoading) return <div className="text-xs text-zinc-400">Loading media…</div>;
  const items = (q.data ?? []).slice(0, limit ?? 60);
  if (!items.length) return empty ? <div className="text-xs text-zinc-400">{empty}</div> : null;
  const visual = items.filter((m) => m.kind === 'video' || m.kind === 'image');
  const rest = items.filter((m) => m.kind !== 'video' && m.kind !== 'image');
  return (
    <div className="space-y-2">
      {!!visual.length && (
        <div className="grid gap-2 sm:grid-cols-2">
          {visual.map((m) => (
            <MediaItem key={m.id} m={m} />
          ))}
        </div>
      )}
      {rest.map((m) => (
        <MediaItem key={m.id} m={m} />
      ))}
    </div>
  );
}
