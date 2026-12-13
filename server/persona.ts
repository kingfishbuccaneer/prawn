import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import type { PersonaUpdateItem } from '../shared/types.ts';
import { recordActivityEvent } from './activity.ts';

const PERSONA_FILE = path.resolve(process.cwd(), 'persona.md');
let cache: { mtimeMs: number; text: string } | null = null;
let missingWarned = false;

const personaUpdates: PersonaUpdateItem[] = [];

export function getPersonaUpdates(): PersonaUpdateItem[] {
  return [...personaUpdates];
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

export async function savePersona(text: string): Promise<string> {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('Persona text cannot be empty');
  await fs.writeFile(PERSONA_FILE, trimmed, 'utf8');
  try {
    const stat = await fs.stat(PERSONA_FILE);
    cache = { mtimeMs: stat.mtimeMs, text: trimmed };
  } catch {
    cache = { mtimeMs: Date.now(), text: trimmed };
  }

  const updateItem: PersonaUpdateItem = {
    id: crypto.randomUUID().slice(0, 8),
    timestamp: new Date().toISOString(),
    preview: trimmed.slice(0, 200).replace(/\n/g, ' '),
    fullLength: trimmed.length,
  };
  personaUpdates.unshift(updateItem);
  if (personaUpdates.length > 10) personaUpdates.pop();

  recordActivityEvent('info', 'Prawn rewrote persona.md successfully');
  return trimmed;
}
