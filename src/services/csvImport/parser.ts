import { Readable } from 'node:stream';

export function parseCsvLine(line: string): string[] {
  const values: string[] = []; let value = ''; let quoted = false;
  for (let index = 0; index < line.length; index++) {
    const character = line[index];
    if (character === '"' && quoted && line[index + 1] === '"') { value += '"'; index++; }
    else if (character === '"') quoted = !quoted;
    else if (character === ',' && !quoted) { values.push(value.trim()); value = ''; }
    else value += character;
  }
  if (quoted) throw new Error('Unclosed quoted value');
  values.push(value.trim()); return values;
}

export async function* parseCsv(stream: Readable): AsyncGenerator<{ rowNumber: number; data: Record<string, string> }> {
  let headers: string[] | null = null; let rowNumber = 0; let buffer = '';
  const parseLine = (rawLine: string): { rowNumber: number; data: Record<string, string> } | null => {
    rowNumber++;
    if (!rawLine.trim()) return null;
    let values: string[];
    try { values = parseCsvLine(rawLine); }
    catch (error) { return { rowNumber, data: { __csv_error: error instanceof Error ? error.message : 'Malformed CSV row' } }; }
    if (!headers) { headers = values.map((value, index) => index === 0 ? value.replace(/^\uFEFF/, '') : value); return null; }
    if (values.length !== headers.length) return { rowNumber, data: { __csv_error: `expected ${headers.length} columns, received ${values.length}` } };
    return { rowNumber, data: Object.fromEntries(headers.map((header, index) => [header, values[index]])) };
  };

  for await (const chunk of stream) {
    buffer += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      const parsed = parseLine(line);
      if (parsed) yield parsed;
    }
  }
  if (buffer.length > 0) { const parsed = parseLine(buffer); if (parsed) yield parsed; }
  if (!headers) throw new Error('CSV file is empty');
}

