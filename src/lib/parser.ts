/**
 * Parser for the .http/.rest file format used by VS Code REST Client and
 * kulala.nvim, extended with file-internal environments. Supports:
 * - Request blocks separated by ### Title lines
 * - Request line: METHOD URL [HTTP/x.y] (or URL alone, starting with http(s)://
 *   or a {{variable}}; the method defaults to GET)
 * - Query string continuation: lines starting with ? or & right after the
 *   request line are appended to the url
 * - Headers: Name: value (only between request line and first blank line)
 * - Body: lines after the first blank line of the block, taken verbatim
 * - Comments (# and //) outside request bodies
 * - Variables: @name = value (default scope) and @name.env = value, both
 *   may reference earlier variables
 * - Active environment declaration: @env = <environment>
 * - Interpolation of {{variable}} and {{variable.env}} in urls, headers,
 *   bodies and variables
 * - Per-request timeout: # @timeout <milliseconds>
 */

interface HttpRequest {
  /** Title from the ### separator line, or a fallback label */
  title: string;
  /** Label from a # @name line, for {{name.response.*}} chaining references */
  name?: string;
  /** Raw # @assert expressions, evaluated against the run-time response */
  asserts?: string[];
  /** From a # @timeout directive, in milliseconds; the executor default
   * applies when unset */
  timeoutMs?: number;
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
  /** Zero-based line index of the request line within the file */
  lineIndex: number;
}

interface HttpVariable {
  name: string;
  /** Environment the value applies to; undefined for the default scope */
  env?: string;
  value: string;
  lineIndex: number;
}

interface HttpFile {
  variables: HttpVariable[];
  requests: HttpRequest[];
  /** Unique environment names found in variable suffixes */
  environments: string[];
  /** Value of the @env declaration, if present */
  environment: string | null;
}

// One piece of a url: a {{reference}}, which may hold spaces, or any other
// character. The lookahead leaves one way to read a reference: with two, a
// line of many that does not match would take exponential time.
const URL_PIECE = String.raw`(?:\{\{[^{}]*\}\}|(?!\{\{[^{}]*\}\})\S)`;
const URL_ONLY = String.raw`https?:\/\/${URL_PIECE}+|\{\{[^}]*\}\}${URL_PIECE}*`;
// The trailing HTTP version is part of the REST Client and kulala syntax.
const HTTP_VERSION = String.raw`(?:\s+HTTP\/[\d.]+)?`;
const REQUEST_LINE = new RegExp(`^([A-Za-z]+)\\s+(${URL_PIECE}+)${HTTP_VERSION}$`);
const URL_ONLY_LINE = new RegExp(`^(${URL_ONLY})${HTTP_VERSION}$`);
// As CodeMirror splits them, so line indexes agree with the source editor.
const LINE_BREAK = /\r\n?|\n/;
const QUERY_CONTINUATION = /^[?&]/;
const VARIABLE_LINE = /^@([A-Za-z0-9_-]+)(?:\.([A-Za-z0-9_-]+))?\s*=\s*(.*)$/;
const HEADER_LINE = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/;
const VARIABLE_REF = /\{\{\s*([A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)?)\s*\}\}/g;
// {{name.response.body.$.field}} / {{name.response.headers.X}} (and the
// symmetric .request form): resolved at run time from a recorded response,
// never at parse time. Only matched whole, so it never collides with the
// {{variable.environment}} syntax above.
const CHAIN_REF =
  /\{\{\s*([A-Za-z0-9_-]+)\.(request|response)\.((?:body|headers)(?:\.[^{}\s]+)?)\s*\}\}/g;
// # @name login: labels the request that follows (or the current one, before
// its body) for chaining references; inside a body it is plain text.
const NAME_LINE = /^#\s*@name\s+([A-Za-z0-9_-]+)\s*$/;
// # @assert status == 200: kulala-style assertion kept as raw text and
// evaluated against the response at run time; never inside a body.
const ASSERT_LINE = /^#\s*@assert\s+(.+)$/;
// # @timeout 5000: per-request timeout in milliseconds; positive integers
// only, anything else is a plain comment.
const TIMEOUT_LINE = /^#\s*@timeout\s+([1-9]\d*)\s*$/;
const ENV_DECLARATION_LINE = /^@env(?:\s*=\s*([A-Za-z0-9_-]+))?\s*$/;
// Any line shaped like an @env declaration, valid name or not, which the
// environment chips rewrite.
const ENV_LINE = /^@env(?:\s*=.*)?$/;

/** Nested references followed along one path before the rest stay literal. */
const MAX_REFERENCE_DEPTH = 64;
/** Longest resolved value, in UTF-16 units; a longer one stays literal. */
const MAX_RESOLVED_LENGTH = 1024 * 1024;
/** Expansions allowed per parse before the remaining references stay literal. */
const MAX_EXPANSIONS = 10_000;

type VariableLookup = (ref: string) => string | undefined;

interface VariableScopes {
  base: Map<string, string>;
  byEnvironment: Map<string, Map<string, string>>;
}

/** Groups the declared variables by scope; the last declaration of a name wins. */
function buildScopes(variables: HttpVariable[]): VariableScopes {
  const base = new Map<string, string>();
  const byEnvironment = new Map<string, Map<string, string>>();

  for (const variable of variables) {
    if (variable.env === undefined) {
      base.set(variable.name, variable.value);
    } else {
      let map = byEnvironment.get(variable.env);
      if (!map) {
        map = new Map();
        byEnvironment.set(variable.env, map);
      }
      map.set(variable.name, variable.value);
    }
  }

  return { base, byEnvironment };
}

function interpolate(text: string, lookup: VariableLookup): string {
  return text.replace(VARIABLE_REF, (match, ref: string) => {
    return lookup(ref) ?? match;
  });
}

/**
 * Resolves variable values, so they can reference other variables in any
 * order, then writes the effective values back into the variables array
 * (for display) and returns the request lookup honoring the active
 * environment.
 */
function resolveVariables(
  variables: HttpVariable[],
  activeEnvironment: string | null
): VariableLookup {
  const { base: rawBase, byEnvironment: rawByEnvironment } = buildScopes(variables);

  // Variables that each reference the previous one twice expand 2^depth
  // times from a few hundred bytes of note, on every keystroke, until the
  // text outgrows the engine's string limit and the parse throws. So a value
  // that resolved without meeting a cycle or the depth limit is expanded
  // once and reused: it cannot depend on the path that reached it, since a
  // path through it back to itself would have been a cycle. Values longer
  // than MAX_RESOLVED_LENGTH, still doubling per level, stay as literal
  // {{ref}} text, as does anything nested past MAX_REFERENCE_DEPTH.
  //
  // A value that touches a cycle is never cached, so a cycle with branching
  // (each variable referencing the next twice, the last pointing back to the
  // first) still expands 2^n times. The expansion budget caps that work.
  const resolved = new Map<string, string | undefined>();
  let pathDependent = false;
  let expansions = 0;

  // Expands `ref` as seen from `context` (an environment, or null for the
  // default scope). `seen` holds the scope-qualified names on the current
  // path: meeting one again is a cycle, left as literal {{ref}} text.
  const resolve = (
    context: string | null,
    ref: string,
    seen: ReadonlySet<string>
  ): string | undefined => {
    const dot = ref.indexOf('.');
    const name = dot > -1 ? ref.slice(0, dot) : ref;
    const scope = dot > -1 ? ref.slice(dot + 1) : context;
    const scoped = scope === null ? undefined : rawByEnvironment.get(scope)?.get(name);
    // Only a bare name falls back to the default scope.
    const raw = scoped ?? (dot > -1 ? undefined : rawBase.get(name));
    if (raw === undefined) {
      return undefined;
    }
    const key = scoped === undefined ? name : `${name}.${scope}`;
    if (seen.has(key)) {
      pathDependent = true;
      return undefined;
    }
    if (resolved.has(key)) {
      return resolved.get(key);
    }
    if (seen.size >= MAX_REFERENCE_DEPTH || ++expansions > MAX_EXPANSIONS) {
      pathDependent = true;
      return undefined;
    }
    const outerPathDependent = pathDependent;
    pathDependent = false;
    const path = new Set(seen).add(key);
    const nextContext = scoped === undefined ? null : scope;
    const expanded = interpolate(raw, (inner) => resolve(nextContext, inner, path));
    const value = expanded.length > MAX_RESOLVED_LENGTH ? undefined : expanded;
    if (!pathDependent) {
      resolved.set(key, value);
    }
    pathDependent = pathDependent || outerPathDependent;
    return value;
  };

  const base = new Map<string, string>();
  for (const [name, raw] of rawBase) {
    base.set(name, resolve(null, name, new Set()) ?? raw);
  }
  const byEnvironment = new Map<string, Map<string, string>>();
  for (const [environment, rawMap] of rawByEnvironment) {
    const resolved = new Map<string, string>();
    for (const [name, raw] of rawMap) {
      resolved.set(name, resolve(environment, `${name}.${environment}`, new Set()) ?? raw);
    }
    byEnvironment.set(environment, resolved);
  }

  // Write back the effective values so the sidebar shows resolved text.
  for (const variable of variables) {
    if (variable.env === undefined) {
      variable.value = base.get(variable.name) ?? variable.value;
    } else {
      variable.value = byEnvironment.get(variable.env)?.get(variable.name) ?? variable.value;
    }
  }

  const lookup: VariableLookup = (ref: string) => {
    const dot = ref.indexOf('.');
    if (dot > -1) {
      return byEnvironment.get(ref.slice(dot + 1))?.get(ref.slice(0, dot));
    }
    if (activeEnvironment) {
      const environmentValue = byEnvironment.get(activeEnvironment)?.get(ref);
      if (environmentValue !== undefined) {
        return environmentValue;
      }
    }
    return base.get(ref);
  };

  return lookup;
}

/**
 * Names of the {{variables}} still left in a request after interpolation
 * (undeclared, or qualified with an environment that does not define them),
 * in order of appearance, without repeats.
 */
function unresolvedVariables(
  request: HttpRequest,
  requestNames: ReadonlySet<string> = new Set()
): string[] {
  const texts = [request.url, ...Object.values(request.headers), request.body ?? ''];
  const names = new Set<string>();
  for (const text of texts) {
    for (const match of text.matchAll(VARIABLE_REF)) {
      names.add(match[1]);
    }
    for (const match of text.matchAll(CHAIN_REF)) {
      // A reference to a labeled request resolves at run time, once that
      // request has been executed; anything else is a typo worth a warning.
      if (!requestNames.has(match[1])) {
        names.add(`${match[1]}.${match[2]}.${match[3]}`);
      }
    }
  }
  return [...names];
}

/** Reads the active environment from the @env declaration line */
function readActiveEnvironment(text: string): string | null {
  return parseHttpFile(text).environment;
}

/**
 * Adds a header, merging with an earlier one of the same name (any case) the
 * way fetch combines repeated headers, so a later line does not silently
 * replace an earlier one. The first spelling of the name is kept.
 */
function addHeader(headers: Record<string, string>, name: string, value: string): void {
  const lowerName = name.toLowerCase();
  const existing = Object.keys(headers).find((key) => key.toLowerCase() === lowerName);
  if (existing === undefined) {
    headers[name] = value;
    return;
  }
  headers[existing] += `${lowerName === 'cookie' ? '; ' : ', '}${value}`;
}

/** Sets the collected body without trailing blank space; an empty one stays unset. */
function attachBody(request: HttpRequest, bodyLines: string[]): void {
  const body = bodyLines.join('\n').replace(/\s+$/, '');
  if (body) {
    request.body = body;
  }
}

/**
 * Parses raw note text into variables and request blocks. Never throws:
 * malformed lines are ignored so that the editor always renders something.
 * With `resolve` off, the {{variables}} stay as written in the note.
 */
function parseHttpFile(text: string, { resolve = true } = {}): HttpFile {
  return parseLines(text, resolve).file;
}

/** The parse, plus the index of the @env declaration line (null if none). */
function parseLines(
  text: string,
  resolve = true
): { file: HttpFile; environmentLine: number | null } {
  const lines = text.split(LINE_BREAK);
  // Found by the walk below, so a body line of the same shape, which is
  // payload, never selects or gets rewritten as the environment.
  let environmentLine: number | null = null;
  const variables: HttpVariable[] = [];
  const requests: HttpRequest[] = [];

  let currentTitle = '';
  let currentRequest: HttpRequest | null = null;
  let pendingName: string | null = null;
  let pendingAsserts: string[] = [];
  let pendingTimeoutMs: number | undefined;
  let sawHeaderOrRequest = false;
  let bodyLines: string[] | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    const separatorMatch = line.match(/^###\s*(.*)$/);
    if (separatorMatch) {
      if (currentRequest && bodyLines) {
        attachBody(currentRequest, bodyLines);
      }
      currentTitle = separatorMatch[1].trim();
      currentRequest = null;
      pendingName = null;
      pendingAsserts = [];
      pendingTimeoutMs = undefined;
      bodyLines = null;
      sawHeaderOrRequest = false;
      continue;
    }

    // Once inside a body, take every line verbatim (even blanks and '#').
    if (currentRequest && bodyLines) {
      bodyLines.push(line);
      continue;
    }

    const trimmed = line.trim();

    if (trimmed === '') {
      // A blank line after a request line or headers starts the body.
      if (currentRequest && sawHeaderOrRequest && !bodyLines) {
        bodyLines = [];
      }
      continue;
    }

    // Comment lines are only meaningful outside a request body.
    if (trimmed.startsWith('#') || trimmed.startsWith('//')) {
      // A # @name line labels the next request (or the current one, before
      // its body) for chaining references; # @assert and # @timeout lines
      // attach to it the same way.
      const nameMatch = line.match(NAME_LINE);
      if (nameMatch) {
        if (currentRequest && !bodyLines) {
          currentRequest.name = nameMatch[1];
        } else if (!currentRequest) {
          pendingName = nameMatch[1];
        }
        continue;
      }
      const assertMatch = line.match(ASSERT_LINE);
      if (assertMatch) {
        const source = assertMatch[1].trim();
        if (currentRequest && !bodyLines) {
          currentRequest.asserts = [...(currentRequest.asserts ?? []), source];
        } else if (!currentRequest) {
          pendingAsserts = [...pendingAsserts, source];
        }
        continue;
      }
      const timeoutMatch = line.match(TIMEOUT_LINE);
      if (timeoutMatch) {
        const timeoutMs = Number(timeoutMatch[1]);
        if (currentRequest && !bodyLines) {
          currentRequest.timeoutMs = timeoutMs;
        } else if (!currentRequest) {
          pendingTimeoutMs = timeoutMs;
        }
      }
      continue;
    }

    const variableMatch = line.match(VARIABLE_LINE);
    // A bare @env right under a request line would start its body instead.
    if (environmentLine === null && ENV_LINE.test(line) && (variableMatch || !currentRequest)) {
      environmentLine = i;
    }
    if (variableMatch) {
      const name = variableMatch[1];
      const env = variableMatch[2];
      variables.push({
        name,
        env: env ?? undefined,
        value: variableMatch[3].trim(),
        lineIndex: i,
      });
      continue;
    }

    if (!currentRequest) {
      const requestMatch = trimmed.match(REQUEST_LINE);
      const urlOnlyMatch = trimmed.match(URL_ONLY_LINE);
      if (requestMatch || urlOnlyMatch) {
        const method = requestMatch ? requestMatch[1].toUpperCase() : 'GET';
        const url = requestMatch ? requestMatch[2] : urlOnlyMatch![1];
        currentRequest = {
          title: currentTitle || url,
          ...(pendingName ? { name: pendingName } : {}),
          ...(pendingAsserts.length > 0 ? { asserts: pendingAsserts } : {}),
          ...(pendingTimeoutMs !== undefined ? { timeoutMs: pendingTimeoutMs } : {}),
          method,
          url,
          headers: {},
          lineIndex: i,
        };
        pendingName = null;
        pendingAsserts = [];
        pendingTimeoutMs = undefined;
        requests.push(currentRequest);
        sawHeaderOrRequest = true;
        bodyLines = null;
      }
      continue;
    }

    // The query string may continue on the lines right after the request line.
    if (QUERY_CONTINUATION.test(trimmed) && Object.keys(currentRequest.headers).length === 0) {
      currentRequest.url += trimmed;
      continue;
    }

    const headerMatch = trimmed.match(HEADER_LINE);
    if (headerMatch) {
      addHeader(currentRequest.headers, headerMatch[1], headerMatch[2].trim());
      sawHeaderOrRequest = true;
    } else {
      // Unrecognized content after headers without a blank separator:
      // treat it as the start of the body so nothing is silently dropped.
      bodyLines = [line];
    }
  }

  if (currentRequest && bodyLines) {
    attachBody(currentRequest, bodyLines);
  }

  const activeEnvironment =
    environmentLine === null
      ? null
      : (lines[environmentLine].match(ENV_DECLARATION_LINE)?.[1] ?? null);
  if (resolve) {
    const lookup = resolveVariables(variables, activeEnvironment);

    for (const request of requests) {
      request.url = interpolate(request.url, lookup);
      for (const name of Object.keys(request.headers)) {
        request.headers[name] = interpolate(request.headers[name], lookup);
      }
      if (request.body !== undefined) {
        request.body = interpolate(request.body, lookup);
      }
    }
  }

  const environments = Array.from(
    new Set(variables.map((variable) => variable.env).filter((value): value is string => !!value))
  );

  return {
    file: { variables, requests, environments, environment: activeEnvironment },
    environmentLine,
  };
}

/** Rewrites (or inserts at the top / removes) the @env declaration line */
function setActiveEnvironment(text: string, environment: string | null): string {
  const { environmentLine } = parseLines(text);
  if (environmentLine !== null) {
    const lines = text.split(LINE_BREAK);
    if (environment) {
      lines[environmentLine] = `@env = ${environment}`;
    } else {
      lines.splice(environmentLine, 1);
    }
    return lines.join('\n');
  }
  return environment ? `@env = ${environment}\n${text}` : text;
}

export type { HttpFile, HttpRequest, HttpVariable };
export {
  parseHttpFile,
  setActiveEnvironment,
  readActiveEnvironment,
  interpolate,
  unresolvedVariables,
  CHAIN_REF,
  URL_PIECE,
  URL_ONLY,
  HTTP_VERSION,
};
