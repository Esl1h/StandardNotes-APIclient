import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { parseHttpFile, setActiveEnvironment, unresolvedVariables } from './parser';

describe('parseHttpFile', () => {
  it('parses a simple GET request', () => {
    const file = parseHttpFile('GET https://api.github.com/zen');

    expect(file.requests).toHaveLength(1);
    expect(file.requests[0]).toMatchObject({
      title: 'https://api.github.com/zen',
      method: 'GET',
      url: 'https://api.github.com/zen',
      headers: {},
    });
    expect(file.requests[0].body).toBeUndefined();
  });

  it('parses multiple blocks with ### titles', () => {
    const text = [
      '### Health',
      'GET https://example.com/health',
      '',
      '### Create',
      'POST https://example.com/items',
      'Content-Type: application/json',
      '',
      '{"name": "x"}',
    ].join('\n');

    const file = parseHttpFile(text);

    expect(file.requests).toHaveLength(2);
    expect(file.requests[0].title).toBe('Health');
    expect(file.requests[0].method).toBe('GET');
    expect(file.requests[1].title).toBe('Create');
    expect(file.requests[1].method).toBe('POST');
    expect(file.requests[1].headers).toEqual({
      'Content-Type': 'application/json',
    });
    expect(file.requests[1].body).toBe('{"name": "x"}');
  });

  it('parses variables and interpolates them in url, headers and body', () => {
    const text = [
      '@baseUrl = https://api.example.com/v1',
      '@token = abc123',
      '',
      '### Authenticated',
      'GET {{baseUrl}}/items',
      'Authorization: Bearer {{token}}',
      '',
      '{"env": "{{baseUrl}}"}',
    ].join('\n');

    const file = parseHttpFile(text);

    expect(file.variables).toEqual([
      { name: 'baseUrl', value: 'https://api.example.com/v1', lineIndex: 0 },
      { name: 'token', value: 'abc123', lineIndex: 1 },
    ]);
    const request = file.requests[0];
    expect(request.url).toBe('https://api.example.com/v1/items');
    expect(request.headers.Authorization).toBe('Bearer abc123');
    expect(request.body).toBe('{"env": "https://api.example.com/v1"}');
  });

  it('interpolates variables inside other variables', () => {
    const text = [
      '@proto = https',
      '@host = {{proto}}://example.com',
      '',
      '### Chained',
      'GET {{host}}/ping',
    ].join('\n');

    const file = parseHttpFile(text);

    expect(file.variables[1]).toMatchObject({
      name: 'host',
      value: 'https://example.com',
    });
    expect(file.requests[0].url).toBe('https://example.com/ping');
  });

  it('keeps unknown variables untouched', () => {
    const file = parseHttpFile('GET https://example.com/?x={{missing}}');

    expect(file.requests[0].url).toBe('https://example.com/?x={{missing}}');
  });

  it('supports URL-only request lines defaulting to GET', () => {
    const file = parseHttpFile('https://example.com/ping');

    expect(file.requests).toHaveLength(1);
    expect(file.requests[0].method).toBe('GET');
    expect(file.requests[0].url).toBe('https://example.com/ping');
  });

  it('ignores comment lines outside request bodies', () => {
    const text = [
      '# top comment',
      '@token = abc',
      '',
      '### Block',
      '# title-ish',
      'GET https://example.com/a',
      'X-Marker: 1',
      '',
      '{"body": true}',
    ].join('\n');

    const file = parseHttpFile(text);

    expect(file.requests).toHaveLength(1);
    expect(file.requests[0].body).toBe('{"body": true}');
  });

  it('preserves blank lines inside a body', () => {
    const text = [
      '',
      '### Body with blanks',
      'GET https://example.com/a',
      '',
      'line1',
      '',
      'line2',
    ];

    const file = parseHttpFile(text.join('\n'));

    expect(file.requests[0].body).toBe('line1\n\nline2');
  });

  it('ignores malformed lines instead of throwing', () => {
    const file = parseHttpFile('not a request\n###\n?? bad');

    expect(file.requests).toHaveLength(0);
  });

  it('records the line index of each request', () => {
    const text = [
      '# comment-ish',
      '',
      '### First',
      'GET https://example.com/a',
      '',
      '### Second',
      'POST https://example.com/b',
    ];

    const file = parseHttpFile(text.join('\n'));

    expect(file.requests).toHaveLength(2);
    expect(file.requests[0].lineIndex).toBe(3);
    expect(file.requests[1].lineIndex).toBe(6);
  });

  it('parses environment variables with dot suffixes', () => {
    const text = [
      '@host = https://api.example.com',
      '@host.staging = https://staging.example.com',
      '@host.prod = https://prod.example.com',
      'GET https://example.com/ping',
    ].join('\n');

    const file = parseHttpFile(text);

    expect(file.environments).toEqual(['staging', 'prod']);
    expect(file.variables[0]).toMatchObject({ name: 'host', value: 'https://api.example.com' });
    expect(file.variables[1]).toMatchObject({
      name: 'host',
      env: 'staging',
      value: 'https://staging.example.com',
    });
  });

  it('reads the active environment from the @env declaration', () => {
    const file = parseHttpFile(
      '@env = staging\n@host.staging = https://x\nGET https://example.com'
    );

    expect(file.environment).toBe('staging');
  });

  it('prefers active environment values and falls back to defaults', () => {
    const text = [
      '@env = staging',
      '@host = https://default.example.com',
      '@host.staging = https://staging.example.com',
      '',
      '### Uses staging',
      'GET {{host}}/ping',
    ].join('\n');

    const file = parseHttpFile(text);

    expect(file.requests[0].url).toBe('https://staging.example.com/ping');
  });

  it('falls back to defaults when the environment does not define the variable', () => {
    const text = [
      '@env = prod',
      '@host = https://default.example.com',
      '@token.prod = prod-token',
      '@token.staging = staging-token',
      '',
      '### Mixed',
      'GET {{host}}/x',
    ].join('\n');

    const file = parseHttpFile(text);

    expect(file.requests[0].url).toBe('https://default.example.com/x');
  });

  it('keeps unknown variables and missing environment refs untouched', () => {
    const file = parseHttpFile('@env = prod\nGET https://example.com/?x={{missing}}');

    expect(file.requests[0].url).toBe('https://example.com/?x={{missing}}');
  });

  it('interpolates qualified environment references explicitly', () => {
    const text = [
      '@env = staging',
      '@token.staging = stg-token',
      '@token.prod = prod-token',
      '',
      '### Explicit',
      'GET https://example.com',
      'Authorization: Bearer {{token.prod}}',
    ].join('\n');

    const file = parseHttpFile(text);

    expect(file.requests[0].headers.Authorization).toBe('Bearer prod-token');
  });

  it('interpolates variables chained inside environment values', () => {
    const text = [
      '@base = https://example.com',
      '@host.prod = {{base}}/prodx',
      '',
      'GET {{host.prod}}/ping',
    ].join('\n');

    const file = parseHttpFile(text);

    expect(file.requests[0].url).toBe('https://example.com/prodx/ping');
  });

  it('updates the @env line with setActiveEnvironment', () => {
    expect(setActiveEnvironment('A\n@env = staging\nB', 'prod')).toBe('A\n@env = prod\nB');
    expect(setActiveEnvironment('@env = staging\nB', null)).toBe('B');
    expect(setActiveEnvironment('A only', 'dev')).toBe('@env = dev\nA only');
  });

  describe('an @env-shaped line inside a request body', () => {
    const body = ['POST https://e.com/', 'Content-Type: text/plain', '', '@env = prod', 'rest'];

    it('is payload, not the environment', () => {
      const file = parseHttpFile(['@token.prod = p', ...body].join('\n'));

      expect(file.environment).toBeNull();
      expect(file.requests[0].body).toBe('@env = prod\nrest');
    });

    it('does not override the real declaration', () => {
      const file = parseHttpFile(['@env = dev', ...body].join('\n'));

      expect(file.environment).toBe('dev');
    });

    it('is never removed or rewritten by setActiveEnvironment', () => {
      const note = ['@env = dev', ...body].join('\n');

      expect(setActiveEnvironment(note, null)).toBe(body.join('\n'));
      expect(setActiveEnvironment(note, 'staging')).toBe(['@env = staging', ...body].join('\n'));
      expect(setActiveEnvironment(body.join('\n'), null)).toBe(body.join('\n'));
      expect(setActiveEnvironment(body.join('\n'), 'staging')).toBe(
        ['@env = staging', ...body].join('\n')
      );
    });
  });

  it('checks the environment scope before the default one', () => {
    const text = [
      '@host = default',
      '@host.staging = staging',
      '@env = staging',
      '### A',
      'GET https://{{host}}/a',
      '',
      '### B',
      'GET https://{{host.staging}}/b',
      '',
      '### C',
      'GET https://{{host.missing}}/c',
      '',
    ].join('\n');

    expect(parseHttpFile(text).requests.map((request) => request.url)).toEqual([
      'https://staging/a',
      'https://staging/b',
      'https://{{host.missing}}/c',
    ]);
  });

  it('falls back to the default scope when the active environment lacks the key', () => {
    const text = '@host = default\n@token.staging = stg\n@env = staging\nGET https://{{host}}/\n';

    expect(parseHttpFile(text).requests[0].url).toBe('https://default/');
  });

  describe('HTTP version suffix', () => {
    it('accepts the version after the url', () => {
      const file = parseHttpFile('GET https://x.y HTTP/1.1\nAccept: */*\n');

      expect(file.requests).toHaveLength(1);
      expect(file.requests[0]).toMatchObject({
        method: 'GET',
        url: 'https://x.y',
        headers: { Accept: '*/*' },
      });
    });

    it('accepts a short version and resolves variables in the url', () => {
      const file = parseHttpFile('@host = https://h.example\nPOST {{host}}/a HTTP/2\n');

      expect(file.requests).toHaveLength(1);
      expect(file.requests[0]).toMatchObject({ method: 'POST', url: 'https://h.example/a' });
    });

    it('still accepts a request line without a version', () => {
      const file = parseHttpFile('GET https://x.y');

      expect(file.requests[0].url).toBe('https://x.y');
    });
  });

  describe('request body trimming', () => {
    it('gives a GET followed by blank lines no body', () => {
      const file = parseHttpFile('### A\nGET https://example.com\n\n\n### B\n');

      expect(file.requests[0].body).toBeUndefined();
    });

    it('gives a trailing GET with blank lines no body', () => {
      const file = parseHttpFile('GET https://example.com\n\n\n');

      expect(file.requests[0].body).toBeUndefined();
    });

    it('drops trailing whitespace from a body but keeps inner blank lines', () => {
      const file = parseHttpFile('POST https://example.com\n\nline1\n\nline2  \n\n \n### Next\n');

      expect(file.requests[0].body).toBe('line1\n\nline2');
    });
  });

  describe('variable resolution', () => {
    const urlOf = (text: string) => parseHttpFile(text).requests[0].url;

    it('resolves a qualified reference in its own environment', () => {
      const text = [
        '@env = dev',
        '@host.dev = dev.x',
        '@host.prod = prod.x',
        '@url.dev = {{host.prod}}/a',
        'GET https://{{url}}',
      ].join('\n');

      expect(urlOf(text)).toBe('https://prod.x/a');
    });

    it('resolves a chain declared in reverse order', () => {
      expect(urlOf('@a = {{b}}\n@b = {{c}}\n@c = 1\nGET https://e/{{a}}\n')).toBe('https://e/1');
    });

    it('leaves a cycle between environments literal without throwing', () => {
      const text = '@env = dev\n@a.dev = {{a.prod}}\n@a.prod = {{a.dev}}\nGET https://e/{{a}}\n';

      expect(urlOf(text)).toBe('https://e/{{a.dev}}');
    });

    it('lets the default scope reference an environment explicitly', () => {
      expect(urlOf('@h.dev = d\n@u = {{h.dev}}/p\nGET https://{{u}}\n')).toBe('https://d/p');
    });
  });

  describe('unresolved variables', () => {
    const unresolved = (text: string) =>
      unresolvedVariables(parseHttpFile(text).requests[0], new Set<string>());

    it('lists the names left in the url, headers and body, once each', () => {
      const text = [
        'POST https://{{host}}/{{id}}',
        'X-Token: {{token}}',
        '',
        '{"id": "{{id}}"}',
      ].join('\n');

      expect(unresolved(text)).toEqual(['host', 'id', 'token']);
    });

    it('skips the variables that were declared', () => {
      expect(unresolved('@host = h\nGET https://{{host}}/{{id}}\n')).toEqual(['id']);
    });

    it('lists a qualified reference to a missing environment as written', () => {
      expect(unresolved('@host = h\nGET https://{{host.missing}}/\n')).toEqual(['host.missing']);
    });

    it('is empty when everything resolved', () => {
      expect(unresolved('@host = h\nGET https://{{host}}/\n')).toEqual([]);
    });
  });

  describe('cyclic variables', () => {
    it.each([
      [
        'self reference in an environment',
        '@env = dev\n@a.dev = {{a}}x\nGET https://e.com/{{a}}\n',
      ],
      [
        'indirect cycle in an environment',
        '@env = dev\n@a.dev = {{b}}\n@b.dev = {{a}}\nGET https://e.com/{{a}}\n',
      ],
      ['indirect cycle in the base scope', '@a = {{b}}\n@b = {{a}}\nGET https://e.com/{{a}}\n'],
      ['self reference in the base scope', '@a = {{a}}\nGET https://e.com/{{a}}\n'],
      [
        'base cycle reached from an environment',
        '@env = dev\n@a = {{b}}\n@b = {{a}}\n@c.dev = {{a}}\nGET https://e.com/{{c}}\n',
      ],
      ['qualified reference to itself', '@a.dev = {{a.dev}}\nGET https://e.com/{{a.dev}}\n'],
    ])('does not throw on %s', (_name, text) => {
      expect(() => parseHttpFile(text)).not.toThrow();
    });

    it('leaves the reference that closes a cycle as literal text', () => {
      const file = parseHttpFile('@env = dev\n@a.dev = {{a}}x\nGET https://e.com/{{a}}\n');

      expect(file.requests).toHaveLength(1);
      expect(file.variables.find((variable) => variable.name === 'a')?.value).toBe('{{a}}x');
      expect(file.requests[0].url).toBe('https://e.com/{{a}}x');
    });

    it('still resolves variables that merely share a dependency', () => {
      const text =
        '@env = dev\n@base = b\n@x.dev = {{base}}1\n@y.dev = {{base}}2\nGET https://e.com/{{x}}{{y}}\n';

      expect(parseHttpFile(text).requests[0].url).toBe('https://e.com/b1b2');
    });
  });

  describe('# @name labels', () => {
    it('labels the next request for chaining', () => {
      const file = parseHttpFile('### Login\n# @name login\nPOST https://example.com/login\n');

      expect(file.requests[0].name).toBe('login');
    });

    it('labels a request from a name line after the request line', () => {
      const file = parseHttpFile('POST https://example.com/login\n# @name login\nAccept: */*\n');

      expect(file.requests[0].name).toBe('login');
    });

    it('keeps a # @name line inside a body as body text', () => {
      const file = parseHttpFile('POST https://example.com\n\n# @name login\nbody\n');

      expect(file.requests[0].body).toBe('# @name login\nbody');
      expect(file.requests[0].name).toBeUndefined();
    });

    it('does not carry a label into the next block', () => {
      const file = parseHttpFile(
        '# @name login\nPOST https://example.com/a\n\n### B\nGET https://example.com/b\n'
      );

      expect(file.requests[0].name).toBe('login');
      expect(file.requests[1].name).toBeUndefined();
    });

    it('does not treat # @name as a variable declaration', () => {
      const file = parseHttpFile('# @name login\nPOST https://example.com/a\n');

      expect(file.variables).toHaveLength(0);
    });

    it('attaches # @assert lines to the request they precede', () => {
      const file = parseHttpFile(
        [
          '### A',
          '# @assert status == 200',
          '# @assert body.$.id exists',
          'GET https://example.com/a',
        ].join('\n')
      );

      expect(file.requests[0].asserts).toEqual(['status == 200', 'body.$.id exists']);
    });

    it('attaches # @assert lines after the request line, before the body', () => {
      const file = parseHttpFile(
        ['GET https://example.com/a', '# @assert status == 200', 'Accept: */*', '', 'body'].join(
          '\n'
        )
      );

      expect(file.requests[0].asserts).toEqual(['status == 200']);
    });

    it('keeps # @assert lines inside a body as body text', () => {
      const file = parseHttpFile('POST https://example.com\n\n# @assert status == 200\nbody\n');

      expect(file.requests[0].asserts).toBeUndefined();
      expect(file.requests[0].body).toBe('# @assert status == 200\nbody');
    });

    it('does not carry asserts into the next block', () => {
      const file = parseHttpFile(
        '# @assert status == 200\nGET https://example.com/a\n\n### B\nGET https://example.com/b\n'
      );

      expect(file.requests[0].asserts).toEqual(['status == 200']);
      expect(file.requests[1].asserts).toBeUndefined();
    });

    it('applies a # @timeout to the request it precedes', () => {
      const file = parseHttpFile('### Slow\n# @timeout 2500\nGET https://example.com/a\n');

      expect(file.requests[0].timeoutMs).toBe(2500);
    });

    it('applies a # @timeout after the request line, before the body', () => {
      const file = parseHttpFile('GET https://example.com/a\n# @timeout 2500\nAccept: */*\n');

      expect(file.requests[0].timeoutMs).toBe(2500);
    });

    it('keeps a # @timeout line inside a body as body text', () => {
      const file = parseHttpFile('POST https://example.com\n\n# @timeout 2500\nbody\n');

      expect(file.requests[0].timeoutMs).toBeUndefined();
      expect(file.requests[0].body).toBe('# @timeout 2500\nbody');
    });

    it('does not carry a timeout into the next block', () => {
      const file = parseHttpFile(
        '# @timeout 2500\nGET https://a.example\n\n### B\nGET https://b.example\n'
      );

      expect(file.requests[0].timeoutMs).toBe(2500);
      expect(file.requests[1].timeoutMs).toBeUndefined();
    });

    it('ignores malformed or non-positive timeouts', () => {
      const file = parseHttpFile(
        [
          '# @timeout 0',
          '# @timeout -5',
          '# @timeout abc',
          '# @timeout',
          'GET https://a.example',
        ].join('\n')
      );

      expect(file.requests[0].timeoutMs).toBeUndefined();
    });
  });

  describe('chaining references', () => {
    const unresolvedWith = (text: string, names: string[]) =>
      unresolvedVariables(parseHttpFile(text).requests[0], new Set(names));

    it('leaves dynamic variables literal for run-time generation', () => {
      const file = parseHttpFile('GET https://example.com/{{$uuid}}\nX-T: {{$randomInt 1 5}}\n');

      expect(file.requests[0].url).toBe('https://example.com/{{$uuid}}');
      expect(file.requests[0].headers['X-T']).toBe('{{$randomInt 1 5}}');
      expect(unresolvedWith('GET https://example.com/{{$uuid}}', [])).toEqual([]);
    });

    it('leaves response references literal for run-time resolution', () => {
      const text = [
        '# @name login',
        'POST https://example.com/login',
        '',
        '### Next',
        'GET https://example.com/x',
        'Authorization: Bearer {{login.response.body.$.token}}',
      ].join('\n');

      const file = parseHttpFile(text);

      expect(file.requests[1].headers.Authorization).toBe('Bearer {{login.response.body.$.token}}');
    });

    it('skips warnings for references to labeled requests', () => {
      const text = 'GET https://example.com/x\nX-Token: {{login.response.headers.X-Token}}\n';

      expect(unresolvedWith(text, ['login'])).toEqual([]);
    });

    it('lists references to labels that do not exist as written', () => {
      const text = 'GET https://example.com/x\nX-Token: {{ghost.response.body.$.token}}\n';

      expect(unresolvedWith(text, ['login'])).toEqual(['ghost.response.body.$.token']);
    });
  });

  describe('robustness', () => {
    // Each level references the one below twice, so the value doubles.
    const ladder = (depth: number) => {
      const lines = ['@v0 = xx'];
      for (let level = 1; level <= depth; level++) {
        lines.push(`@v${level} = {{v${level - 1}}}{{v${level - 1}}}`);
      }
      return [...lines, `GET https://e.com/{{v${depth}}}`].join('\n');
    };

    it('bounds the expansion of variables that double per level', () => {
      const started = Date.now();
      const file = parseHttpFile(ladder(30));

      expect(Date.now() - started).toBeLessThan(1000);
      expect(file.requests[0].url.length).toBeLessThan(4 * 1024 * 1024);
      expect(file.requests[0].url).toContain('{{v');
      expect(file.variables.find((variable) => variable.name === 'v10')?.value).toBe(
        'x'.repeat(2 ** 11)
      );
    });

    it('leaves a reference nested past the depth limit literal', () => {
      // Declared top down, so the first value resolved is the deepest one.
      const lines: string[] = [];
      for (let level = 200; level >= 1; level--) {
        lines.push(`@v${level} = {{v${level - 1}}}`);
      }
      const text = [...lines, '@v0 = end', 'GET https://e.com/{{v200}}'].join('\n');

      expect(() => parseHttpFile(text)).not.toThrow();
      expect(parseHttpFile(text).requests[0].url).toMatch(/^https:\/\/e\.com\/\{\{v\d+\}\}$/);
    });

    it('never throws on arbitrary text', () => {
      fc.assert(
        fc.property(fc.string({ unit: 'binary' }), (text) => {
          expect(() => parseHttpFile(text)).not.toThrow();
        })
      );
    });

    it('never throws on text built from .http building blocks', () => {
      const piece = fc.constantFrom(
        '### t',
        '@env = dev',
        '@env = prod',
        '@a = {{b}}',
        '@b = {{a}}',
        '@a.dev = {{a}}x',
        '@b.prod = {{a.dev}}',
        '@c = {{c}}',
        'GET https://x.y/{{a}}',
        'POST {{b}} HTTP/1.1',
        'X-A: {{a}}',
        '',
        '  "k": {{b}}',
        '# c'
      );
      fc.assert(
        fc.property(fc.array(piece, { maxLength: 20 }), (pieces) => {
          expect(() => parseHttpFile(pieces.join('\n'))).not.toThrow();
        })
      );
    });
  });

  describe('// comments', () => {
    it('ignores // comment lines outside request bodies', () => {
      const text = [
        '// top comment',
        '### Block',
        '// before the request line',
        'GET https://example.com/a',
        '// between request line and headers',
        'X-Marker: 1',
        '',
        '{"body": true}',
      ].join('\n');

      const file = parseHttpFile(text);

      expect(file.requests).toHaveLength(1);
      expect(file.requests[0].headers).toEqual({ 'X-Marker': '1' });
      expect(file.requests[0].body).toBe('{"body": true}');
    });

    it('keeps // lines that are part of a body', () => {
      const file = parseHttpFile('POST https://example.com\n\nline1\n// still body\nline3');

      expect(file.requests[0].body).toBe('line1\n// still body\nline3');
    });
  });

  describe('repeated headers', () => {
    it('joins repeated headers with a comma, as fetch would on the wire', () => {
      const file = parseHttpFile('GET https://x.y\nAccept: text/html\nAccept: application/json\n');

      expect(file.requests[0].headers).toEqual({ Accept: 'text/html, application/json' });
    });

    it('joins repeated Cookie headers with a semicolon', () => {
      const file = parseHttpFile('GET https://x.y\nCookie: a=1\nCookie: b=2\n');

      expect(file.requests[0].headers).toEqual({ Cookie: 'a=1; b=2' });
    });

    it('treats names that differ only in case as one header, keeping the first spelling', () => {
      const file = parseHttpFile('GET https://x.y\ncontent-type: a\nContent-Type: b\n');

      expect(file.requests[0].headers).toEqual({ 'content-type': 'a, b' });
    });

    it('does not mix headers across requests', () => {
      const file = parseHttpFile(
        'GET https://x.y\nAccept: a\n\n### Two\nGET https://x.y\nAccept: b\n'
      );

      expect(file.requests[0].headers).toEqual({ Accept: 'a' });
      expect(file.requests[1].headers).toEqual({ Accept: 'b' });
    });
  });

  describe('multiline query strings', () => {
    it('appends ? and & continuation lines to the url', () => {
      const text = ['GET https://x.y/search', '  ?q=term', '  &page=2', 'Accept: */*', ''].join(
        '\n'
      );

      const file = parseHttpFile(text);

      expect(file.requests[0].url).toBe('https://x.y/search?q=term&page=2');
      expect(file.requests[0].headers).toEqual({ Accept: '*/*' });
    });

    it('resolves variables inside continuation lines', () => {
      const file = parseHttpFile('@q = abc\nGET https://x.y/s\n?q={{q}}\n');

      expect(file.requests[0].url).toBe('https://x.y/s?q=abc');
    });

    it('leaves a ? line in the body untouched', () => {
      const file = parseHttpFile('POST https://x.y\n\n?not=a-query\n');

      expect(file.requests[0].url).toBe('https://x.y');
      expect(file.requests[0].body).toBe('?not=a-query');
    });
  });

  describe('url-only lines starting with a variable', () => {
    it('accepts {{baseUrl}}/path without a method, defaulting to GET', () => {
      const file = parseHttpFile(
        '@baseUrl = https://api.example.com\n\n### Ping\n{{baseUrl}}/ping\n'
      );

      expect(file.requests).toHaveLength(1);
      expect(file.requests[0]).toMatchObject({
        method: 'GET',
        url: 'https://api.example.com/ping',
        title: 'Ping',
      });
    });

    it('accepts spaces inside the braces and an HTTP version', () => {
      const file = parseHttpFile('@h = https://x.y\n{{ h }}/a HTTP/1.1\nAccept: */*\n');

      expect(file.requests[0]).toMatchObject({ method: 'GET', url: 'https://x.y/a' });
      expect(file.requests[0].headers).toEqual({ Accept: '*/*' });
    });

    it('does not start a request from a {{variable}} line inside a body', () => {
      const file = parseHttpFile('POST https://x.y\n\n{{token}}\n');

      expect(file.requests).toHaveLength(1);
      expect(file.requests[0].body).toBe('{{token}}');
    });
  });
  it('keeps a branching cycle of variables fast and leaves the cyclic reference literal', () => {
    // Each variable references the next twice and the last points back to the
    // first: a cycle defeats the cache, so unbounded expansion grows as 2^n.
    const n = 20;
    const lines = [];
    for (let i = 0; i < n - 1; i++) {
      lines.push(`@a${i} = {{a${i + 1}}}{{a${i + 1}}}`);
    }
    lines.push(`@a${n - 1} = {{a0}}`);
    lines.push('GET https://x.y/{{a0}}');

    const startedAt = performance.now();
    const file = parseHttpFile(lines.join('\n'));

    expect(performance.now() - startedAt).toBeLessThan(1000);
    expect(file.variables.at(-1)?.value).toBe('{{a0}}');
  });
});

describe('line endings', () => {
  it('separates requests of a note with Windows line endings', () => {
    const text = [
      '@env = dev',
      '@token.dev = SECRET',
      '### One',
      '# @name one',
      'POST https://a.io/x',
      'X-A: 1',
      '',
      'body',
      'more',
      '',
      '### Two',
      'GET https://b.io/{{token}}',
    ];
    const unix = parseHttpFile(text.join('\n'));

    expect(unix.requests.map((request) => request.body)).toEqual(['body\nmore', undefined]);
    expect(parseHttpFile(text.join('\r\n'))).toEqual(unix);
    expect(parseHttpFile(text.join('\r'))).toEqual(unix);
  });

  it('switches the environment of a note with Windows line endings', () => {
    const changed = setActiveEnvironment('@env = dev\r\nGET https://a.io\r\n', 'prod');

    expect(parseHttpFile(changed).environment).toBe('prod');
    expect(parseHttpFile(changed).requests).toHaveLength(1);
  });
});

describe('spaces inside the braces of a url', () => {
  it.each([
    ['GET https://x.io/{{ id }}', 'https://x.io/7'],
    ['GET https://x.io/{{ id }}/a HTTP/1.1', 'https://x.io/7/a'],
    ['https://x.io/{{ id }}?q={{ id }}', 'https://x.io/7?q=7'],
    ['{{ host }}/{{ id }}', 'https://h/7'],
    ['GET https://x.io/?n={{$randomInt 1 10}}', 'https://x.io/?n={{$randomInt 1 10}}'],
  ])('reads %s', (line, url) => {
    const file = parseHttpFile(`@id = 7\n@host = https://h\n${line}\n`);

    expect(file.requests.map((request) => request.url)).toEqual([url]);
  });

  it('still refuses text after the url', () => {
    expect(parseHttpFile('GET https://x.io/{{ id }} and more').requests).toEqual([]);
  });

  it('refuses a long line of references fast', () => {
    const startedAt = performance.now();
    parseHttpFile(`GET ${'{{a}}'.repeat(5000)} and more`);
    parseHttpFile(`GET ${'{{'.repeat(5000)} and more`);

    expect(performance.now() - startedAt).toBeLessThan(500);
  });
});
