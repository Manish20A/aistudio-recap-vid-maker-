/**
 * Character reference audit.
 *
 * Counting names is exact and belongs in code, not in a model. The audit
 * produces the report the studio shows before voicing, and the flags the
 * deterministic repairs act on. It never rewrites anything by itself.
 */
import type {
  ActionRead,
  CharacterReferenceReport,
  CharacterRegistryEntry
} from '../types/recap.js';
import { evaluateActionEvidence } from './actionReader.js';
import { castKeysMatch } from './characterNames.js';
import { findNearDuplicateNarration, findPlaceholderReference } from './scriptDoctor.js';

export interface AuditLine {
  narration: string;
  characters?: string[];
  /** Real scene number shown in the studio. Falls back to array index. */
  scene?: number;
  /** Structured physical read for this panel, used to check the action verb. */
  action?: ActionRead;
  /** Prose description, used as fallback evidence when there is no read. */
  visual?: string;
  /** Printed panel text, used to check names against what the page actually says. */
  ocrText?: string;
  /** Additional combined panel evidence (description + action + printed text). */
  evidence?: string;
}

const PRONOUN = /\b(he|him|his|she|her|hers|they|them|their)\b/i;
const GENERIC_HANDLE = /\b(the (?:student|bully|man in the suit|man in a suit|guy|kid|boy|blonde|blond|leader|classmate|suited man|young man))\b/i;

function countWord(haystack: string, needle: string): number {
  if (!needle) return 0;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matches = haystack.match(new RegExp(`\\b${escaped}\\b`, 'gi'));
  return matches ? matches.length : 0;
}

function normalize(value: string): string {
  return (value || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
}

/** Registry entry for a vision label ("the man in the suit"), if any. */
function entryForLabel(label: string, registry: CharacterRegistryEntry[]): CharacterRegistryEntry | undefined {
  const key = normalize(label);
  if (!key) return undefined;
  return registry.find((entry) =>
    entry.aliases.some((alias) => {
      const aliasKey = normalize(alias);
      return aliasKey === key || (aliasKey.length >= 4 && castKeysMatch(aliasKey, key));
    })
  );
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function textMentionsForm(text: string, form: string): boolean {
  const clean = (form || '').trim();
  if (!clean) return false;
  return new RegExp(`\\b${escapeRegExp(clean)}\\b`, 'i').test(text);
}

function mentionedCharacterNames(text: string, registry: CharacterRegistryEntry[]): CharacterRegistryEntry[] {
  return registry.filter((entry) =>
    [entry.name, entry.shortName]
      .filter(Boolean)
      .some((form) => textMentionsForm(text, form as string))
  );
}

export function auditCharacterReferences(
  lines: AuditLine[],
  registry: CharacterRegistryEntry[]
): CharacterReferenceReport {
  const characters = registry.map((entry) => {
    let fullNameUses = 0;
    let shortNameUses = 0;
    let epithetUses = 0;
    let pronounUses = 0;

    lines.forEach((line, index) => {
      const text = line.narration || '';
      const fullNameCount = countWord(text, entry.name);
      fullNameUses += fullNameCount;
      if (entry.shortName && entry.shortName !== entry.name) {
        // "Kim Jae-min" also contains "Jae-min"; don't count one mention twice.
        shortNameUses += Math.max(0, countWord(text, entry.shortName) - fullNameCount);
      }
      if (entry.epithet) epithetUses += countWord(text, entry.epithet);

      const present = (line.characters || [])
        .map((label) => entryForLabel(label, registry))
        .filter(Boolean);
      const onlyThisOne = present.length === 1 && present[0] === entry;
      const mentionsHim = [entry.name, entry.shortName, entry.epithet]
        .filter(Boolean)
        .some((form) => new RegExp(`\\b${(form as string).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(text));
      if (onlyThisOne && !mentionsHim && PRONOUN.test(text)) pronounUses += 1;
      void index;
    });

    return {
      id: entry.id,
      name: entry.name,
      shortName: entry.shortName,
      epithet: entry.epithet,
      fullNameUses,
      shortNameUses,
      epithetUses,
      pronounUses,
      total: fullNameUses + shortNameUses + epithetUses + pronounUses
    };
  });

  const flags: CharacterReferenceReport['flags'] = [];
  const previousNonEmpty: Array<{ text: string; scene: number }> = [];

  lines.forEach((line, index) => {
    const text = line.narration || '';
    const sceneNo = typeof line.scene === 'number' ? line.scene : index;
    if (!text.trim()) return;
    const presentEntries = Array.from(new Set(
      (line.characters || [])
        .map((label) => entryForLabel(label, registry)?.id)
        .filter((id): id is string => !!id)
    ));

    const named = registry.some((entry) =>
      [entry.name, entry.shortName, entry.epithet]
        .filter(Boolean)
        .some((form) => textMentionsForm(text, form as string))
    );

    const placeholder = findPlaceholderReference(text);
    if (placeholder) {
      flags.push({
        scene: sceneNo,
        kind: 'character-placeholder',
        detail: `Uses generic placeholder "${placeholder}" instead of a character name: "${text.slice(0, 80)}"`
      });
    }

    // A line that names a different registry character from the one(s) the
    // vision pass listed for this panel — unless the panel's own printed text
    // or visual evidence names them — is the shape of an identity swap.
    if (presentEntries.length > 0) {
      const presentSet = new Set(presentEntries);
      const evidence = [line.ocrText || '', line.evidence || '', line.visual || ''].join(' ');
      const mentioned = mentionedCharacterNames(text, registry);
      const misplaced = mentioned.find((entry) => {
        if (presentSet.has(entry.id)) return false;
        return ![entry.name, entry.shortName]
          .filter(Boolean)
          .some((form) => textMentionsForm(evidence, form as string));
      });
      if (misplaced) {
        const presentNames = Array.from(new Set(
          (line.characters || [])
            .map((label) => entryForLabel(label, registry))
            .filter((entry): entry is CharacterRegistryEntry => !!entry)
            .map((entry) => entry.name || entry.shortName || entry.epithet || '')
            .filter(Boolean)
        ));
        flags.push({
          scene: sceneNo,
          kind: 'name-mismatch',
          detail: `Names ${misplaced.name || misplaced.shortName}, who is not in this panel's cast (${presentNames.join(', ') || 'other character'}): "${text.slice(0, 80)}"`
        });
      }
    }

    if (presentEntries.length >= 2 && PRONOUN.test(text) && !named) {
      flags.push({
        scene: sceneNo,
        kind: 'ambiguous-pronoun',
        detail: `Two people on the panel, only a pronoun in the line: "${text.slice(0, 80)}"`
      });
    }

    const generic = text.match(GENERIC_HANDLE);
    if (generic && registry.length > 0 && !named) {
      flags.push({
        scene: sceneNo,
        kind: 'handle-drift',
        detail: `Uses "${generic[1]}" instead of a locked name or epithet: "${text.slice(0, 80)}"`
      });
    }

    const windowRecords = previousNonEmpty.slice(-5);
    let duplicateOf: { text: string; scene: number } | null = null;
    for (let i = windowRecords.length - 1; i >= 0; i -= 1) {
      if (normalize(text) === normalize(windowRecords[i].text)) {
        duplicateOf = windowRecords[i];
        break;
      }
    }
    if (!duplicateOf) {
      const duplicateMatch = findNearDuplicateNarration(text, windowRecords.map((record) => record.text), 5);
      if (duplicateMatch) duplicateOf = windowRecords[duplicateMatch.index] || null;
    }
    if (duplicateOf) {
      flags.push({
        scene: sceneNo,
        kind: 'duplicate-line',
        detail: `Repeats scene ${duplicateOf.scene}: "${text.slice(0, 80)}"`
      });
    }
    previousNonEmpty.push({ text, scene: sceneNo });
    if (previousNonEmpty.length > 24) previousNonEmpty.shift();

    // The line's action verb must be backed by the panel's own mechanics. This
    // is the report that catches "he salutes" over a cocked fist; it never
    // blocks the voiceover.
    const actionEvidence = evaluateActionEvidence(text, line.action, line.visual);
    if (!actionEvidence.ok) {
      flags.push({
        scene: sceneNo,
        kind: 'action-mismatch',
        detail: actionEvidence.reason || `"${actionEvidence.verb}" is not supported by the panel's mechanics`
      });
    }
  });

  // Three consecutive lines in a row opening on the same word reads like a list.
  const spoken = lines.filter((line) => (line.narration || '').trim().length > 0);
  let run = 1;
  for (let i = 1; i < spoken.length; i++) {
    const prev = (spoken[i - 1].narration || '').trim().split(/\s+/)[0]?.toLowerCase();
    const curr = (spoken[i].narration || '').trim().split(/\s+/)[0]?.toLowerCase();
    run = prev && prev === curr ? run + 1 : 1;
    if (run === 3) {
      const sceneNo = typeof spoken[i].scene === 'number' ? spoken[i].scene : i;
      flags.push({
        scene: sceneNo,
        kind: 'repeated-opener',
        detail: `Three consecutive lines open with "${curr}"`
      });
    }
  }

  return { characters, flags: flags.slice(0, 40), generatedAt: Date.now() };
}
