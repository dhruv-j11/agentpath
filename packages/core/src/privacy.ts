import type { DeterministicTask } from "@agentpath/contracts";

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decode(value: string) {
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos|nbsp);/gi, (original, entity: string) => {
    if (!entity.startsWith("#")) return entities[entity.toLowerCase()] ?? original;
    const point = entity[1]?.toLowerCase() === "x" ? Number.parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : original;
  });
}

function normalize(value: string) {
  let decoded = decode(value);
  try { decoded = decodeURIComponent(decoded); } catch { /* Preserve malformed escapes for matching. */ }
  return decoded.normalize("NFKC").toLowerCase();
}

export class EvidencePrivacy {
  readonly #values: string[];
  readonly #trustedNames: Set<string>;
  readonly #hosts: Set<string>;
  #inputAttempted = false;

  /**
   * with operator-enabled text capture, names observed after input are recorded through the same
   * input-value redaction instead of being withheld. Off by default.
   */
  readonly captureText: boolean;

  constructor(task: Pick<DeterministicTask, "steps" | "assertions"> & Partial<Pick<DeterministicTask, "allowedHosts">>, captureText = false) {
    this.captureText = captureText;
    this.#hosts = new Set(task.allowedHosts);
    this.#values = [...new Set(task.steps.flatMap((step) =>
      step.action === "fill" && step.value ? [normalize(step.value)] : []))];
    this.#trustedNames = new Set([...task.steps, ...task.assertions].flatMap((operation) => {
      if (!("target" in operation)) return [];
      const name = operation.target.by === "role" ? operation.target.name : operation.target.label;
      return name === undefined ? [] : [name];
    }));
  }

  addValue(value: string) { if (value) this.#values.push(normalize(value)); }

  inputAttempted() { this.#inputAttempted = true; }
  get suppressScreenshots() { return this.#inputAttempted; }

  // Suppress the whole field instead of replacing substrings inside identifiers or semantic names.
  redact(value: string) {
    const normalized = normalize(value);
    const sensitive = this.#values.some((secret) => {
      if (secret.length >= 4) return normalized.includes(secret);
      return normalized.split(/[^\p{L}\p{N}_]+/u).includes(secret) || normalized === secret;
    });
    return sensitive ? "[redacted]" : value;
  }

  /**
   * Free text the operator asked to capture. Every task-supplied input value is replaced in
   * place with "[input value]": values of four or more characters wherever they occur, shorter values only as
   * whole words. Text in which normalization still reveals a value is withheld entirely.
   */
  redactText(value: string): string | undefined {
    let text = value;
    for (const secret of this.#values) {
      const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const pattern = secret.length < 4 ? `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])` : escaped;
      text = text.replace(new RegExp(pattern, "giu"), "[input value]");
      const remaining = normalize(text);
      if (secret.length < 4 ? remaining.split(/[^\p{L}\p{N}_]+/u).includes(secret) : remaining.includes(secret)) return undefined;
    }
    return text;
  }

  /** Whether names the task does not use are currently withheld because input was typed (and capture is off). */
  get withholdingAfterInput(): boolean { return this.#inputAttempted && !this.captureText; }

  name(role: string, value: string) {
    if (this.#inputAttempted && !this.captureText && !this.#trustedNames.has(value)) {
      return { name: "", nameState: "withheld" as const };
    }
    // Free-form rendered text can already contain prefilled or application-owned secrets.
    if (["StaticText", "InlineTextBox", "paragraph", "generic"].includes(role)) {
      return { name: "", nameState: "withheld" as const };
    }
    const name = this.redact(value);
    return name === "[redacted]" ? { name: "", nameState: "redacted" as const } : { name: name.slice(0, 1000) };
  }

  origin(url: URL) {
    return this.#inputAttempted && !this.#hosts.has(url.host) ? "[withheld-origin]" : url.origin;
  }

  /** An allowed host is the operator's own text, so it stays; any other host is withheld after input. */
  host(value: string) {
    return this.#inputAttempted && !this.#hosts.has(value) ? "[withheld-after-input]" : this.redact(value);
  }

  path(value: string) {
    return this.#inputAttempted && value !== "/" ? "/[withheld-after-input]" : this.redact(value);
  }
}
