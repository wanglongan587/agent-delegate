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
      // Space before # inside quotes + escaped quote before # ensures quote tracking is exercised
      assert.deepEqual(
        parseSkillFrontmatter(
          '---\nname: a\' # inside single \' # tail\ndescription: b" # inside double " \\" # still-unquoted\n---\nbody',
        ),
        {
          name: "a' # inside single '",
          description: 'b" # inside double " \\"',
        },
      );
      assert.deepEqual(parseSkillFrontmatter('---\nname: "abc\\\ndescription: "ok\\"\n---\n'), {
        name: 'abc\\',
        description: 'ok"',
      });
      assert.deepEqual(
        parseSkillFrontmatter(
          '---\nname: foo\\"" # not-comment "\ndescription: bar#baz\n---\nbody',
        ),
        {
          name: 'foo\\"" # not-comment "',
          description: 'bar#baz',
        },
      );
      assert.deepEqual(
        parseSkillFrontmatter('---\nname: "  padded  "\ndescription: \'  spaced  \'\n---\n'),
        {
          name: 'padded',
          description: 'spaced',
        },
      );
      assert.deepEqual(parseSkillFrontmatter('---\nname: ""\ndescription: \'\'\n---\nFallback'), {
        name: null,
        description: 'Fallback',
      });
      // Mid-string BOM is preserved; only leading BOM is stripped
      assert.deepEqual(parseSkillFrontmatter('---\nname: a\ufeffb\n---\n'), {
        name: 'a\ufeffb',
        description: '',
      });
      // Non-leading comment line with colon must not set name
      assert.deepEqual(parseSkillFrontmatter('---\n# name: bad\n  name: indented\n---\nbody'), {
        name: null,
        description: 'body',
      });
      // Block scalar with trailing blank lines and nested indentation
      assert.deepEqual(
        parseSkillFrontmatter(
          '---\nname: >+2\n  one\n    two\n\n  three\n\n\ndescription: ok\n---\n',
        ),
        {
          name: 'one two\nthree',
          description: 'ok',
        },
      );
      assert.deepEqual(
        parseSkillFrontmatter('---\nname: |\n  one\n    two\n\n\ndescription: ok\n---\n'),
        {
          name: 'one\n  two',
          description: 'ok',
        },
      );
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
        'name: |2- # block',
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
      assert.deepEqual(parseSkillFrontmatter('---\nname: |\n  \n  \ndescription: x\n---\n'), {
        name: null,
        description: 'x',
      });
    });

    it('ignores blank lines, comments, indented lines, and malformed lines in frontmatter', () => {
      const md = [
        '---',
        '',
        '   ',
        '# comment',
        '  # indented comment',
        '  indented: ignored',
        'no-colon-line',
        'extra: value',
        'name: valid-name',
        '---',
        '',
        '---',
        '***',
        '___',
        '######   ',
        '  ##   Fallback Heading  ',
      ].join('\n');
      assert.deepEqual(parseSkillFrontmatter(md), {
        name: 'valid-name',
        description: 'Fallback Heading',
      });
      // Lines containing --- or ### mid-line must not be dropped as HR or strip mid-line hashes
      assert.deepEqual(parseSkillFrontmatter('not --- hr\nnext'), {
        name: null,
        description: 'not --- hr',
      });
    });

    it('handles empty frontmatter and missing frontmatter with fallback name and description', () => {
      assert.deepEqual(parseSkillFrontmatter('---\n---\n\n\nFirst line', '  fallback  '), {
        name: 'fallback',
        description: 'First line',
      });
      assert.deepEqual(parseSkillFrontmatter('---\n---', 'only-fallback'), {
        name: 'only-fallback',
        description: '',
      });
      assert.deepEqual(parseSkillFrontmatter('---\nname: x\n---', 'unused'), {
        name: 'x',
        description: '',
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
      assert.equal(
        updateSkillFrontmatterMetadata('---\n---\n\n\nBody', 'n', 'd'),
        '---\nname: n\ndescription: d\n---\nBody',
      );
      assert.equal(
        updateSkillFrontmatterMetadata('---\nversion: 1\n\n\n---\nBody', 'n', 'd'),
        '---\nname: n\ndescription: d\nversion: 1\n\n---\nBody',
      );
    });
  });
});
