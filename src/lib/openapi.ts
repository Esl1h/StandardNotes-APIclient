/**
 * Renders the whole .http file as an OpenAPI 3.1 document: one operation
 * per request block, with the query string and headers as parameters and
 * the body as an example under its content type. The {{variables}} stay as
 * written, since the document is made to be shared and their values may be
 * secrets. Two blocks with the same path and method collapse into the last
 * one, the way the file itself redefines them.
 */

import { parseHttpFile, type HttpRequest } from './parser';

// The scheme and host, or the variable that stands for them before a path.
const ORIGIN = /^(?:[a-z][a-z\d+.-]*:\/\/[^/]*|\{\{[^{}]*\}\}(?=\/))/i;

/** The path and the query string of a url as written: a URL parser would
 * escape the braces of a {{variable}}. */
function splitUrl(url: string): { path: string; query: string } {
  const [target, query = ''] = url.split('#')[0].split(/\?(.*)/);
  return { path: target.replace(ORIGIN, '') || '/', query };
}

/** The content type of a request body, by any letter case, without
 * parameters such as charset; text/plain when no content-type is set. */
function bodyContentType(request: HttpRequest): string {
  const found = Object.keys(request.headers).find((name) => name.toLowerCase() === 'content-type');
  const value = found === undefined ? undefined : request.headers[found];
  return (value ?? 'text/plain').split(';')[0].trim();
}

/** The OpenAPI operation object of one request block. */
function operation(request: HttpRequest): Record<string, unknown> {
  const parameters: Array<Record<string, unknown>> = [];
  for (const name of new Set(new URLSearchParams(splitUrl(request.url).query).keys())) {
    parameters.push({ name, in: 'query', schema: { type: 'string' } });
  }
  for (const name of Object.keys(request.headers)) {
    parameters.push({ name, in: 'header', schema: { type: 'string' } });
  }

  const item: Record<string, unknown> = { summary: request.title };
  if (parameters.length > 0) {
    item.parameters = parameters;
  }
  if (request.body !== undefined) {
    item.requestBody = {
      content: {
        [bodyContentType(request)]: { schema: { type: 'string' }, example: request.body },
      },
    };
  }
  return item;
}

/** The whole file as an OpenAPI 3.1 JSON document. */
function toOpenApi(text: string): string {
  // Null-prototype maps: the path and the method come from the note, and
  // a "__proto__" key on a plain object would write to Object.prototype.
  const paths: Record<string, Record<string, unknown>> = Object.create(null);
  for (const request of parseHttpFile(text, { resolve: false }).requests) {
    const { path } = splitUrl(request.url);
    paths[path] ??= Object.create(null);
    paths[path][request.method.toLowerCase()] = operation(request);
  }
  return JSON.stringify(
    {
      openapi: '3.1.0',
      info: { title: 'Standard Notes API Client requests', version: '1.0.0' },
      paths,
    },
    null,
    2
  );
}

export { toOpenApi };
