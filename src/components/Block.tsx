import React from 'react';
import { type HttpRequest, unresolvedVariables } from '../lib/parser';
import { executeRequest, type ExecutionResult } from '../lib/executor';
import { recordRequest, recordResponse, resolveChainedRequest } from '../lib/chaining';
import { resolveDynamicRequest } from '../lib/dynamicVars';
import { findIgnoredHeaders } from '../lib/forbiddenHeaders';
import { evaluateAssert } from '../lib/asserts';
import { toCurl } from '../lib/curl';
import { toHttpie } from '../lib/httpie';
import { COPY_FEEDBACK_MS, copyText } from '../lib/clipboard';
import { prettyPrintBody } from '../lib/prettyPrint';
import { type HTTPError, type HTTPResponse } from '../lib/types';

/** Characters of a response body rendered before "Show all"; the DOM of a
 * multi-megabyte <pre> freezes a WebView. */
const DISPLAY_LIMIT = 200_000;

/** `text` up to `limit` UTF-16 code units, never splitting a surrogate
 * pair: a lone half at the cut would render as a replacement character. */
function capText(text: string, limit: number): string {
  const slice = text.slice(0, limit);
  const last = slice.charCodeAt(slice.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? slice.slice(0, -1) : slice;
}

interface BlockProperties {
  request: HttpRequest;
  /** True while the caret inside the source sits on this request */
  active: boolean;
  /** Labels of the requests in this file, to tell chaining references from typos */
  requestNames?: ReadonlySet<string>;
  /** Click scroll-to-source callback (moves the editor caret here) */
  onSelect: () => void;
}

interface BlockDriverState {
  running: boolean;
  response?: HTTPResponse;
  error?: HTTPError;
  /** Formatted (pretty printed) body; null when the body is not JSON */
  prettyBody: string | null;
  /** Object URL of a binary response, for the preview and the download link */
  binaryUrl: string | null;
  /** Outcome of each assert source, computed once per run: evaluating one
   * can re-parse the whole response body, too costly to repeat per render */
  assertResults?: Map<string, boolean>;
  /** True once the user asked for a body longer than DISPLAY_LIMIT in full */
  showFullBody: boolean;
  /** Outcome of the last copy, shown on its button for a moment */
  copied: { target: CopyTarget; ok: boolean } | null;
}

type CopyTarget = 'curl' | 'httpie' | 'body';

/** File name for a downloaded response, with the extension of its type;
 * never taken from the url, which may carry a secret (see render). */
function downloadName(contentType: string): string {
  const extension = /^[a-z]+\/([a-z0-9]+)(?:[+;]|$)/i.exec(contentType)?.[1];
  return extension ? `response.${extension.toLowerCase()}` : 'response';
}

/** Ids for the elements that label a block, unique per instance. */
let nextBlockId = 0;

/**
 * One .http request block: summary line, Run button and inline response
 * (volatile; never written back to the note text); clicking the block
 * scrolls the source editor to the request line.
 */
class Block extends React.Component<BlockProperties, BlockDriverState> {
  abortController?: AbortController;
  copiedTimer?: ReturnType<typeof setTimeout>;
  labelId = `block-${++nextBlockId}`;

  constructor(props: BlockProperties) {
    super(props);
    this.state = {
      running: false,
      prettyBody: null,
      binaryUrl: null,
      showFullBody: false,
      copied: null,
    };
  }

  componentWillUnmount() {
    this.abortController?.abort();
    // Marks a run still in flight as stale, so its result is dropped.
    this.abortController = undefined;
    this.releaseBinaryUrl();
    clearTimeout(this.copiedTimer);
  }

  releaseBinaryUrl() {
    if (this.state.binaryUrl) {
      URL.revokeObjectURL(this.state.binaryUrl);
    }
  }

  run = (): Promise<ExecutionResult | undefined> => {
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;
    this.releaseBinaryUrl();
    this.setState({
      running: true,
      response: undefined,
      error: undefined,
      prettyBody: null,
      binaryUrl: null,
      showFullBody: false,
      assertResults: undefined,
    });
    // Chained references resolve from responses and sent requests recorded
    // by earlier runs; dynamic variables are generated fresh on every
    // execution. Neither is ever written back into the note. Only labels
    // the note still defines resolve, as the unresolved warning says.
    // Dynamic variables go first, so text pulled in from a recorded response
    // is never expanded as if the user had written it in the note.
    const sent = resolveChainedRequest(
      resolveDynamicRequest(this.props.request),
      this.props.requestNames
    );
    // The label the run started under; the props may change before it ends.
    const { name } = this.props.request;
    return executeRequest(sent, {
      signal: controller.signal,
      ...(this.props.request.timeoutMs !== undefined
        ? { timeoutMs: this.props.request.timeoutMs }
        : {}),
    }).then((result) => {
      // A newer run owns the state; this stale result must not overwrite it.
      if (this.abortController !== controller) {
        return;
      }
      if (name && result.response) {
        // The request as it was sent feeds {{name.request.*}} references.
        recordRequest(name, sent);
        recordResponse(name, result.response);
      }
      const { response } = result;
      this.setState({
        running: false,
        assertResults: response
          ? new Map(
              (this.props.request.asserts ?? []).map((source) => [
                source,
                evaluateAssert(source, response) ?? false,
              ])
            )
          : undefined,
        response: result.response,
        error: result.error,
        prettyBody: result.response ? prettyPrintBody(result.response.body) : null,
        binaryUrl: result.response?.binary
          ? URL.createObjectURL(result.response.binary.blob)
          : null,
      });
      return result;
    });
  };

  cancel = () => {
    this.abortController?.abort();
  };

  // Arrow keys move the focus between blocks; Enter and Space activate the
  // focused block, unless the key was meant for a button inside it.
  handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const block = event.currentTarget;
    if (event.target !== block) {
      return;
    }
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      event.preventDefault();
      const sibling =
        event.key === 'ArrowDown' ? block.nextElementSibling : block.previousElementSibling;
      if (sibling instanceof HTMLElement && sibling.classList.contains('block')) {
        sibling.focus();
      }
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      this.props.onSelect();
    }
  };

  closeResponse = () => {
    this.releaseBinaryUrl();
    this.setState({
      running: false,
      response: undefined,
      error: undefined,
      prettyBody: null,
      binaryUrl: null,
      showFullBody: false,
    });
  };

  copy = async (target: CopyTarget, text: string) => {
    const ok = await copyText(text);
    clearTimeout(this.copiedTimer);
    this.setState({ copied: { target, ok } });
    this.copiedTimer = setTimeout(() => this.setState({ copied: null }), COPY_FEEDBACK_MS);
  };

  /** The label of a copy button: the outcome right after a copy, else `idle` */
  copyLabel(target: CopyTarget, idle: string): string {
    const { copied } = this.state;
    if (copied?.target !== target) {
      return idle;
    }
    return copied.ok ? 'Copied' : 'Copy failed';
  }

  copyBody = () => {
    const { response } = this.state;
    if (response) {
      void this.copy('body', response.body);
    }
  };

  render() {
    const { request, active, requestNames, onSelect } = this.props;
    const { running, response, error, prettyBody, binaryUrl, showFullBody } = this.state;
    const ignoredHeaders = findIgnoredHeaders(request.headers);
    const unresolved = unresolvedVariables(request, requestNames);
    const bodyText = prettyBody ?? response?.body ?? '';
    const bodyCapped = bodyText.length > DISPLAY_LIMIT && !showFullBody;

    // The url is resolved, secrets included ({{token}} in a query string),
    // so it only ever appears as text: a host theme stylesheet can read any
    // attribute with a selector and send what matches to its own server.
    return (
      <div
        className={active ? 'block active' : 'block'}
        onClick={onSelect}
        onKeyDown={this.handleKeyDown}
        // A group, not a button: the block holds real buttons inside, and
        // interactive content must not nest under role=button. The group
        // itself stays focusable and keyboard-navigable.
        role="group"
        tabIndex={0}
        aria-labelledby={`${this.labelId}-method ${this.labelId}-url`}
      >
        <div className="block-summary">
          {running ? (
            <button
              className="cancel"
              onClick={(event) => {
                event.stopPropagation();
                this.cancel();
              }}
              title="Cancel request"
            >
              Cancel
            </button>
          ) : (
            <button
              className="run"
              onClick={(event) => {
                event.stopPropagation();
                this.run();
              }}
              title="Run request"
            >
              Run
            </button>
          )}
          <span className="method" id={`${this.labelId}-method`}>
            {request.method}
          </span>
          <span className="url" id={`${this.labelId}-url`}>
            {request.url}
          </span>
          <button
            className="copy-curl"
            onClick={(event) => {
              event.stopPropagation();
              void this.copy('curl', toCurl(request));
            }}
            title="Copy this request as a cURL command (with the variables already resolved, quoted for POSIX shells)"
          >
            {this.copyLabel('curl', 'Copy as cURL')}
          </button>
          <button
            className="copy-cmd"
            onClick={(event) => {
              event.stopPropagation();
              void this.copy('httpie', toHttpie(request));
            }}
            title="Copy this request as an HTTPie command (with the variables already resolved, quoted for POSIX shells)"
          >
            {this.copyLabel('httpie', 'Copy as HTTPie')}
          </button>
        </div>
        {ignoredHeaders.length > 0 && (
          <div className="warning">Browsers ignore these headers: {ignoredHeaders.join(', ')}</div>
        )}
        {request.body !== undefined && /^(?:GET|HEAD)$/.test(request.method) && (
          <div className="warning">Browsers send no body with {request.method}</div>
        )}
        {unresolved.length > 0 && (
          <div className="warning">Unresolved variables: {unresolved.join(', ')}</div>
        )}
        {running && <div className="running">Running...</div>}
        {response && (
          <div className="response">
            <div className="response-meta">
              <span className={response.status < 400 ? 'status ok' : 'status err'}>
                {response.status}
              </span>
              <span>{response.timeMs} ms</span>
              <span
                title={
                  response.sizeIsDecoded
                    ? 'Size of the decoded body; the server did not report content-length'
                    : 'Size reported by the content-length header'
                }
              >
                {response.sizeBytes} B{response.sizeIsDecoded ? ' (decoded)' : ''}
              </span>
              {response.redirectedTo && (
                <span
                  className="redirected"
                  title="The request followed redirects; this is the final URL"
                >
                  → {response.redirectedTo}
                </span>
              )}
              {!response.binary && (
                <button
                  className="copy-body"
                  onClick={(event) => {
                    event.stopPropagation();
                    this.copyBody();
                  }}
                  title="Copy the raw response body (exactly as received)"
                >
                  {this.copyLabel('body', 'Copy body')}
                </button>
              )}
              <button
                className="close"
                onClick={(event) => {
                  event.stopPropagation();
                  this.closeResponse();
                }}
                title="Close response"
              >
                ×
              </button>
            </div>
            <details className="response-headers">
              <summary>Headers ({Object.keys(response.headers).length})</summary>
              {Object.entries(response.headers).map(([name, value]) => (
                <div className="header-row" key={name}>
                  <span className="header-name">{name}</span>
                  {': '}
                  <span className="header-value">{value}</span>
                </div>
              ))}
            </details>
            {request.asserts && request.asserts.length > 0 && (
              <div className="asserts">
                {request.asserts.map((source, index) => {
                  // An assert edited since the run is not in the map yet.
                  const passed =
                    this.state.assertResults?.get(source) ??
                    (response ? (evaluateAssert(source, response) ?? false) : false);
                  return (
                    <div
                      className={passed ? 'assert pass' : 'assert fail'}
                      key={`${index}-${source}`}
                      title={
                        passed
                          ? undefined
                          : 'Failing or malformed assertion; a malformed one never passes'
                      }
                    >
                      {passed ? '✓' : '✗'} {source}
                    </div>
                  );
                })}
              </div>
            )}
            {response.binary ? (
              <div className="binary-response">
                {binaryUrl && response.binary.contentType.startsWith('image/') && (
                  <img src={binaryUrl} alt="Response preview" />
                )}
                {binaryUrl && (
                  <a
                    href={binaryUrl}
                    download={downloadName(response.binary.contentType)}
                    onClick={(event) => event.stopPropagation()}
                  >
                    Download ({response.binary.contentType}, {response.sizeBytes} B)
                  </a>
                )}
              </div>
            ) : (
              <>
                <pre className="response-body">
                  {bodyCapped ? capText(bodyText, DISPLAY_LIMIT) : bodyText}
                </pre>
                {bodyCapped && (
                  <button
                    className="show-all"
                    onClick={(event) => {
                      event.stopPropagation();
                      this.setState({ showFullBody: true });
                    }}
                    title="Render the rest of the body; large ones can slow the editor down"
                  >
                    Show all ({Math.round(bodyText.length / 1024)} KB)
                  </button>
                )}
              </>
            )}
          </div>
        )}
        {error && (
          <div className="error">
            Request failed ({error.kind}): {error.message}
            {error.hint && <div className="error-hint">{error.hint}</div>}
          </div>
        )}
      </div>
    );
  }
}

export default Block;
