import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  formatSkillMarkdown,
  parseSkillFrontmatter,
  updateSkillFrontmatterMetadata,
} from './skill-frontmatter.js';

describe('domain/workspaces/skill-frontmatter', () => {
  describe('parseSkillFrontmatter', () => {
    it('parses BOM, CRLF, CR line endings, inline comments, and plain values', () => {
      const md =
        '\ufeff---\r\nname: demo-skill # trailing note\rdescription: Fast helper # note\r\n---\r\nBody text';
      assert.deepEqual(parseSkillFrontmatter(md), {
        name: 'demo-skill',
        description: 'Fast helper',
      });
    });

    it('parses double-quoted escapes and single-quoted escaped apostrophes', () => {
      const md = [
        '---',
        'name: "quoted\\\\name\\n\\r\\t\\"ok\\x"',
        "description: 'it''s # not a comment'",
        '---',
        '# Heading',
      ].join('\n');
      assert.deepEqual(parseSkillFrontmatter(md), {
        name: 'quoted\\name\n\r\t"okx',
        description: "it's # not a comment",
      });
    });

    it('handles unclosed quotes cleanly', () => {
      assert.deepEqual(parseSkillFrontmatter('---\nname: "unclosed\ndescription: \'open\n---\n'), {
        name: 'unclosed',
        description: 'open',
      });
    });

    it('parses literal | and folded > block scalars with blank lines and comments', () => {
      const literalMd = [
        '---',
        'name: | # block',
        '  line one',
        '',
        '  line two',
        '',
        'description: >',
        '  para one',
        '  continues',
        '',
        '  para two',
        '',
        '  ',
        '---',
        'body',
      ].join('\n');
      assert.deepEqual(parseSkillFrontmatter(literalMd), {
        name: 'line one\n\nline two',
        description: 'para one continues\npara two',
      });
    });

    it('ignores blank lines, comments, indented lines, and malformed lines in frontmatter', () => {
      const md = [
        '---',
        '',
        '# comment',
        '  indented: ignored',
        'no-colon-line',
        'extra: value',
        'name: valid-name',
        '---',
        '',
        '---',
        '***',
        '# Fallback Heading',
      ].join('\n');
      assert.deepEqual(parseSkillFrontmatter(md), {
        name: 'valid-name',
        description: 'Fallback Heading',
      });
    });

    it('handles empty frontmatter and missing frontmatter with fallback name and description', () => {
      assert.deepEqual(parseSkillFrontmatter('---\n---\n\n\nFirst line', '  fallback  '), {
        name: 'fallback',
        description: 'First line',
      });
      assert.deepEqual(parseSkillFrontmatter('no frontmatter\nsecond', '   '), {
        name: null,
        description: 'no frontmatter',
      });
      assert.deepEqual(parseSkillFrontmatter('---\n---\n   \n---\n'), {
        name: null,
        description: '',
      });
    });
  });

  describe('formatSkillMarkdown', () => {
    it('preserves existing valid frontmatter containing a non-empty name', () => {
      const existing = '---\r\nname: keep-me\r\ncustom: true\r\n---\r\nHello';
      assert.equal(
        formatSkillMarkdown('other', 'desc', existing),
        '---\nname: keep-me\ncustom: true\n---\nHello',
      );
    });

    it('prepends formatted YAML frontmatter when missing or lacking name', () => {
      assert.equal(
        formatSkillMarkdown('simple', 'plain desc', '\n\n# Body'),
        '---\nname: simple\ndescription: plain desc\n---\n# Body',
      );
      assert.equal(
        formatSkillMarkdown('', 'colon: value', '---\ndescription: old\n---\n\nActual body'),
        '---\nname: ""\ndescription: "colon: value"\n---\nActual body',
      );
      assert.equal(
        formatSkillMarkdown(' leading', 'has # hash', ''),
        '---\nname: " leading"\ndescription: "has # hash"\n---\n',
      );
      assert.equal(
        formatSkillMarkdown('-dash', 'quote"here', ''),
        '---\nname: "-dash"\ndescription: "quote\\"here"\n---\n',
      );
    });
  });

  describe('updateSkillFrontmatterMetadata', () => {
    it('delegates to formatSkillMarkdown when frontmatter is absent', () => {
      assert.equal(
        updateSkillFrontmatterMetadata('Body only', 'alpha', 'Beta'),
        '---\nname: alpha\ndescription: Beta\n---\nBody only',
      );
    });

    it('replaces name and description (including block scalars) while preserving other keys and body', () => {
      const original = [
        '---',
        'name: |',
        '  old name',
        '',
        '  extra line',
        'version: 2',
        'nested:',
        '  name: keep-nested',
        'description: >',
        '  old desc',
        '',
        '---',
        '',
        'Skill body',
      ].join('\n');
      assert.equal(
        updateSkillFrontmatterMetadata(original, 'new-name', 'New description'),
        [
          '---',
          'name: new-name',
          'description: New description',
          'version: 2',
          'nested:',
          '  name: keep-nested',
          '---',
          'Skill body',
        ].join('\n'),
      );
    });

    it('handles empty body after frontmatter update', () => {
      assert.equal(
        updateSkillFrontmatterMetadata('---\nname: old\ndescription: old\n---\n', 'n', 'd'),
        '---\nname: n\ndescription: d\n---\n',
      );
    });
  });
});
