// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { Text } from '@codemirror/state';
import * as utils from '../src/utils';
import { comboToDisplay, eventToCombo, matchesKeyCombo } from '../src/keybindings';
import { computeResolution, parseConflictBlocks } from '../src/components/ConflictExtension';

vi.hoisted(() => { Object.defineProperty(navigator, 'platform', { value: 'MacIntel' }); });
vi.mock('../src/context/AppContext', () => ({ useSessionContext: () => ({}) }));
import { buildNewFileHunks } from '../src/components/DiffView';

describe('shortenPath', () => {
  it('only replaces the home directory itself', () => {
    expect(utils.shortenPath('/Users/bob', '/Users/bob')).toBe('~');
    expect(utils.shortenPath('/Users/bob/x', '/Users/bob')).toBe('~/x');
    expect(utils.shortenPath('/Users/bobby/x', '/Users/bob')).toBe('/Users/bobby/x');
    expect(utils.shortenPath('/mnt/Users/bob/x', '/Users/bob')).toBe('/mnt/Users/bob/x');
  });
});

describe('recorded key combos match the keys that were pressed', () => {
  const cases: KeyboardEventInit[] = [
    { key: 'k', metaKey: true },
    { key: 'k', metaKey: true, ctrlKey: true },
    { key: '+', metaKey: true, shiftKey: true },
    { key: '+' },
  ];
  for (const init of cases) {
    it(JSON.stringify(init), () => {
      const e = new KeyboardEvent('keydown', init);
      expect(matchesKeyCombo(e, eventToCombo(e)!)).toBe(true);
    });
  }

  it('displays the plus key', () => {
    expect(comboToDisplay('Cmd++')).toBe('⌘+');
  });
});

describe('new file diff', () => {
  it('does not add a line for the trailing newline', () => {
    const [hunk] = buildNewFileHunks('a\nb\n');
    expect(hunk.lines.map(l => l.content)).toEqual(['a', 'b']);
    expect(hunk.header).toContain('+1,2 ');
    expect(buildNewFileHunks('a')[0].lines).toHaveLength(1);
  });
});

describe('conflict resolution', () => {
  const resolve = (src: string, type: 'current' | 'incoming' | 'both') => {
    const doc = Text.of(src.split('\n'));
    const [block] = parseConflictBlocks(doc);
    const { from, to, insert } = computeResolution(doc, block, type);
    return doc.replace(from, to, Text.of(insert.split('\n'))).toString();
  };

  it('leaves the base section of diff3 conflicts out of the result', () => {
    const src = 'top\n<<<<<<< HEAD\nours\n||||||| abc123\nbase\n=======\ntheirs\n>>>>>>> other\nend\n';
    expect(resolve(src, 'current')).toBe('top\nours\nend\n');
    expect(resolve(src, 'incoming')).toBe('top\ntheirs\nend\n');
    expect(resolve(src, 'both')).toBe('top\nours\ntheirs\nend\n');
  });

  it('does not treat a Markdown heading underline as the separator', () => {
    const src = '<<<<<<< HEAD\nTitle\n==========\nours\n=======\ntheirs\n>>>>>>> other\n';
    expect(resolve(src, 'current')).toBe('Title\n==========\nours\n');
    expect(resolve(src, 'incoming')).toBe('theirs\n');
  });
});
