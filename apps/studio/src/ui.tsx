import { useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  AlertCircle, AlertTriangle, Check, CircleDashed, CircleOff, Copy, ExternalLink, FileWarning, HelpCircle, Info,
  LoaderCircle, Minus, X,
} from "lucide-react";

const icons = {
  passed: Check, failed: X, cancelled: Minus, running: LoaderCircle, incomplete: CircleDashed, unreadable: FileWarning,
  stale: HelpCircle, abandoned: CircleOff,
};
const labels: Partial<Record<keyof typeof icons, string>> = { stale: "stale · liveness uncertain" };

/** Run or operation status. The word is always present; color and icon only reinforce it. */
export function Status({ value }: { value: keyof typeof icons }) {
  const Icon = icons[value];
  return <span className={`status ${value}`}><Icon size={12} aria-hidden="true" />{labels[value] ?? value}</span>;
}

export type Tone = "good" | "bad" | "warn" | "info" | "neutral" | "accent";
export function Badge({ tone = "neutral", children, plain = false }: { tone?: Tone; children: ReactNode; plain?: boolean }) {
  return <span className={`badge ${tone}${plain ? " plain" : ""}`}>{children}</span>;
}

export function Header({ eyebrow, title, description, actions, meta }: {
  eyebrow?: ReactNode; title: string; description?: ReactNode; actions?: ReactNode; meta?: ReactNode;
}) {
  return <header className="page-header">
    <div>{eyebrow && <div className="eyebrow">{eyebrow}</div>}<h1>{title}</h1>
      {description && <p>{description}</p>}{meta && <div className="meta-row">{meta}</div>}</div>
    {actions && <div className="header-actions">{actions}</div>}
  </header>;
}

export function Notice({ children, error = false, tone }: { children: ReactNode; error?: boolean; tone?: "info" | "warning" | "error" }) {
  const kind = tone ?? (error ? "error" : "info");
  const Icon = kind === "error" ? AlertCircle : kind === "warning" ? AlertTriangle : Info;
  return <div className={`notice ${kind}`} role={kind === "error" ? "alert" : "status"}>
    <Icon size={16} aria-hidden="true" /><div>{children}</div>
  </div>;
}

export function Empty({ title, children, action, inline = false }: { title: string; children: ReactNode; action?: ReactNode; inline?: boolean }) {
  return <div className={`empty${inline ? " inline" : ""}`}><CircleDashed size={22} aria-hidden="true" /><strong>{title}</strong><p>{children}</p>{action}</div>;
}

/** A disclosure whose content is mounted only while open, so collapsed text never duplicates visible text. */
export function Disclosure({ title, children, defaultOpen = false, onToggle }: {
  title: ReactNode; children: ReactNode; defaultOpen?: boolean; onToggle?: (open: boolean) => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const id = useId();
  return <div className="disclosure-block">
    <button type="button" className="disclosure-toggle" aria-expanded={open} aria-controls={id}
      onClick={() => { setOpen(!open); onToggle?.(!open); }}>{title}</button>
    <div id={id} hidden={!open} className={open ? "stack-sm" : undefined}
      style={open ? { paddingBottom: "var(--space-3)" } : undefined}>{open && children}</div>
  </div>;
}

export function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  return <button type="button" className="icon-button" style={{ width: 26, minHeight: 26 }} aria-label={copied ? "Copied" : label} title={label}
    onClick={() => { void navigator.clipboard?.writeText(value).then(() => setCopied(true)).catch(() => {}); }}>
    {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
  </button>;
}

/** Full-size screenshot viewer on a native modal dialog: Escape closes it and focus returns to the opener. */
export function Lightbox({ src, caption, description, onClose }: {
  src: string; caption: string; description: string; onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const original = useRef<HTMLAnchorElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
    close.current?.focus();
  }, []);
  return <dialog ref={dialog} className="lightbox" aria-label={description} onClose={onClose}
    onKeyDown={(event) => {
      if (event.key !== "Tab") return;
      const last = failed ? close.current : original.current;
      const boundary = event.shiftKey ? close.current : last;
      if (document.activeElement !== boundary) return;
      event.preventDefault();
      (event.shiftKey ? last : close.current)?.focus();
    }}
    onClick={(event) => { if (event.target === dialog.current) dialog.current?.close(); }}>
    <div className="lightbox-frame">
      <div className="spread"><span className="small secondary">{caption}</span>
        <div className="row"><button type="button" ref={close} className="button compact" onClick={() => dialog.current?.close()}><X size={15} /> Close screenshot</button>
          {!failed && <a ref={original} className="button compact" href={src} target="_blank" rel="noreferrer"><ExternalLink size={13} /> Open original</a>}</div></div>
      {failed ? <Notice error>The local image could not be loaded. Check the run’s evidence integrity and restore the original from a backup if available.</Notice>
        : <img src={src} alt={description} onError={() => {
          setFailed(true);
          close.current?.focus();
        }} />}
    </div>
  </dialog>;
}

export function milliseconds(value: number) {
  return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${value} ms`;
}

export function dateLabel(value?: string) {
  return value ? new Date(value).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "Time unavailable";
}

export function relativeTime(value?: string, now = Date.now()) {
  if (!value) return "Time unavailable";
  const seconds = Math.round((now - new Date(value).getTime()) / 1000);
  if (!Number.isFinite(seconds)) return "Time unavailable";
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days < 14 ? `${days} d ago` : dateLabel(value);
}

export function shortId(id: string) {
  return id.slice(0, 8);
}
