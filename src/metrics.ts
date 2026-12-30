export type Labels = Record<string, string | number>;

export type GaugeSample = {
  name: string;
  help: string;
  value: number;
  labels?: Labels;
  type?: "gauge" | "counter";
};

type CounterEntry = {
  name: string;
  help: string;
  labelsKey: string;
  labels: Labels;
  value: number;
};

function labelString(labels?: Labels): string {
  if (!labels) return "";
  const entries = Object.entries(labels)
    .filter(([, value]) => value !== undefined && value !== null)
    .sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) return "";
  const body = entries
    .map(([key, value]) => `${key}="${String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`)
    .join(",");
  return `{${body}}`;
}

function formatValue(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
}

export class Metrics {
  private counters = new Map<string, CounterEntry>();
  private startedAt = Date.now();

  increment(name: string, help: string, labels: Labels = {}, value = 1): void {
    const labelsKey = labelString(labels);
    const key = `${name}|${labelsKey}`;
    const existing = this.counters.get(key);
    if (existing) {
      existing.value += value;
      return;
    }
    this.counters.set(key, { name, help, labels: { ...labels }, labelsKey, value });
  }

  counterValue(name: string, labels: Labels = {}): number {
    return this.counters.get(`${name}|${labelString(labels)}`)?.value ?? 0;
  }

  uptimeSeconds(): number {
    return Math.floor((Date.now() - this.startedAt) / 1000);
  }

  reset(): void {
    this.counters.clear();
    this.startedAt = Date.now();
  }

  render(gauges: GaugeSample[]): string {
    const lines: string[] = [];
    const emitted = new Set<string>();

    const groups = new Map<string, GaugeSample[]>();
    for (const gauge of gauges) {
      const list = groups.get(gauge.name) ?? [];
      list.push(gauge);
      groups.set(gauge.name, list);
    }
    for (const [name, samples] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const type = samples[0].type ?? "gauge";
      lines.push(`# HELP ${name} ${samples[0].help.replace(/\n/g, " ")}`);
      lines.push(`# TYPE ${name} ${type}`);
      for (const sample of samples) {
        lines.push(`${name}${labelString(sample.labels)} ${formatValue(sample.value)}`);
      }
      emitted.add(name);
    }

    const counterGroups = new Map<string, CounterEntry[]>();
    for (const entry of this.counters.values()) {
      const list = counterGroups.get(entry.name) ?? [];
      list.push(entry);
      counterGroups.set(entry.name, list);
    }
    for (const [name, entries] of [...counterGroups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      if (emitted.has(name)) {
        lines.push(`# TYPE ${name} counter`);
      } else {
        lines.push(`# HELP ${name} ${entries[0].help.replace(/\n/g, " ")}`);
        lines.push(`# TYPE ${name} counter`);
      }
      for (const entry of entries.sort((a, b) => a.labelsKey.localeCompare(b.labelsKey))) {
        lines.push(`${name}${entry.labelsKey} ${formatValue(entry.value)}`);
      }
    }
    return `${lines.join("\n")}\n`;
  }
}

export type ParsedSample = { name: string; labels: string; value: string };

export function parseExposition(body: string): ParsedSample[] {
  const samples: ParsedSample[] = [];
  for (const line of body.split("\n")) {
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{[^}]*\})?\s+(\S+)$/.exec(line.trim());
    if (match) samples.push({ name: match[1], labels: match[2] ?? "", value: match[3] });
  }
  return samples;
}
