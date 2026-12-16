import fs from 'fs/promises';
import path from 'path';
import type { PersonaUpdateItem } from '../shared/types.ts';

const PERSONA_FILE = path.resolve(process.cwd(), 'persona.md');
let cache: { mtimeMs: number; text: string } | null = null;
let missingWarned = false;

// persona.md is edited in the repo, not by the bot, so there is nothing to list here.
// Kept so the dashboard's data shape stays the same.
export function getPersonaUpdates(): PersonaUpdateItem[] {
  return [];
}

/**
 * Reads persona.md (re-read automatically when the file changes).
 * Falls back to `fallback` if the file is missing.
 */
export async function loadPersona(
  vars: { name: string; operator: string },
  fallback: string,
): Promise<string> {
  let text = fallback;
  try {
    const stat = await fs.stat(PERSONA_FILE);
    if (!cache || cache.mtimeMs !== stat.mtimeMs) {
      cache = { mtimeMs: stat.mtimeMs, text: await fs.readFile(PERSONA_FILE, 'utf8') };
    }
    text = cache.text;
    missingWarned = false;
  } catch {
    if (!missingWarned) {
      console.warn('persona.md not found, using the default prompt');
      missingWarned = true;
    }
  }
  return text.replace(/\{\{name\}\}/g, vars.name).replace(/\{\{operator\}\}/g, vars.operator);
}

export async function getRawPersonaText(): Promise<string> {
  try {
    const stat = await fs.stat(PERSONA_FILE);
    if (!cache || cache.mtimeMs !== stat.mtimeMs) {
      cache = { mtimeMs: stat.mtimeMs, text: await fs.readFile(PERSONA_FILE, 'utf8') };
    }
    return cache.text;
  } catch {
    return 'persona.md not found.';
  }
}

