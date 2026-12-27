import React from 'react';
import EditorKit from '@standardnotes/editor-kit';
import { type EditorKitDelegate } from '@standardnotes/editor-kit';
import { SAMPLE_HTTP_TEXT } from '../lib/sampleHttp';
import { HttpFile, parseHttpFile, setActiveEnvironment } from '../lib/parser';
import { httpPreview } from '../lib/preview';
import { EchoGuard } from '../lib/echoGuard';
import { setPreferenceStore } from '../lib/layout';
import { saveToShownNote, type KitNote } from '../lib/kitSave';
import './Editor.css';
import EditorInternal from './EditorInternal';
import ErrorBoundary from './ErrorBoundary';

/** How long to wait for Standard Notes to stream the note before saying so */
const NOTE_WAIT_MS = 5000;

interface EditorInterface {
  httpFile: HttpFile;
  rawText: string;
  /** Bumped on every note switch; resets the editor's undo history */
  historyEpoch: number;
  /** True once Standard Notes has streamed the note in */
  noteReceived: boolean;
  /** True when no note arrived within NOTE_WAIT_MS */
  waitTimedOut: boolean;
  /** True while the last save inside Standard Notes failed */
  saveFailed: boolean;
}

export default class Editor extends React.Component<Record<string, never>, EditorInterface> {
  // Only these entry points are used; tests stub this field.
  editorKit!: Pick<
    EditorKit,
    'onEditorValueChanged' | 'getComponentDataValueForKey' | 'setComponentDataValueForKey'
  >;

  constructor(props: Record<string, never>) {
    super(props);
    this.configureEditorKit();
    // Nothing is rendered until setEditorRawText delivers the note: an
    // editable placeholder would swallow typing that EditorKit drops.
    this.state = {
      httpFile: parseHttpFile(''),
      rawText: '',
      historyEpoch: 0,
      noteReceived: false,
      waitTimedOut: false,
      saveFailed: false,
    };
  }

  waitTimer?: ReturnType<typeof setTimeout>;

  echoGuard = new EchoGuard();

  /** The note EditorKit last streamed; setEditorRawText does not carry the id */
  noteUuid?: string;

  /** That note itself, which saves go to */
  shownNote?: KitNote;

  /** The note whose text is shown; streamed text of another one is a switch */
  shownNoteUuid?: string;

  /** True when the last streamed text already counted as a note switch */
  switchHandled = false;

  componentDidMount() {
    this.waitTimer = setTimeout(() => this.setState({ waitTimedOut: true }), NOTE_WAIT_MS);
  }

  componentWillUnmount() {
    clearTimeout(this.waitTimer);
  }

  configureEditorKit = () => {
    const delegate: EditorKitDelegate = {
      onNoteValueChange: async (note) => {
        this.noteUuid = note.uuid;
        this.shownNote = note;
      },
      setEditorRawText: (text: string) => {
        // A late echo of an earlier save would undo what was typed since.
        if (this.echoGuard.isStaleEcho(this.noteUuid, text, this.state.rawText)) {
          return;
        }
        const httpFile = parseHttpFile(text);
        // EditorKit takes the note identity from every stream, metadata-only
        // ones included, so text arriving after one for the new note looks
        // like an update of the same note and clearUndoHistory never comes.
        // The switch is told from the note id instead.
        const switched = this.noteUuid !== this.shownNoteUuid;
        this.shownNoteUuid = this.noteUuid;
        this.switchHandled = switched;
        this.setState(({ historyEpoch }) => ({
          rawText: text,
          httpFile,
          noteReceived: true,
          historyEpoch: switched ? historyEpoch + 1 : historyEpoch,
        }));
      },
      // EditorKit calls this after setEditorRawText when the note changed.
      clearUndoHistory: () => {
        if (this.switchHandled) {
          this.switchHandled = false;
          return;
        }
        this.setState(({ historyEpoch }) => ({ historyEpoch: historyEpoch + 1 }));
      },
      handleRequestForContentHeight: () => undefined,
      generateCustomPreview: (text: string) => ({ plain: httpPreview(text) }),
    };

    this.editorKit = new EditorKit(delegate, {
      mode: 'plaintext',
      coallesedSaving: true,
      coallesedSavingDelay: 350,
    });
    // The split width lives in the component data, which the app keeps on
    // the component item; localStorage alone is lost in sandboxed or
    // per-session iframe origins.
    setPreferenceStore({
      get: (key) => this.editorKit.getComponentDataValueForKey(key),
      set: (key, value) => this.editorKit.setComponentDataValueForKey(key, value),
    });
  };

  handleTextChange = (rawText: string) => {
    const httpFile = parseHttpFile(rawText);
    this.setState({ rawText, httpFile });
    this.saveNote(rawText);
  };

  saveNote = (text: string) => {
    this.echoGuard.recordSave(text);
    /** This will work in an SN context, but breaks the standalone editor,
     * so we need to catch the error
     */
    try {
      this.shownNote = saveToShownNote(this.editorKit, this.shownNote, text, () =>
        this.editorKit.onEditorValueChanged(text)
      );
      if (this.state.saveFailed) {
        this.setState({ saveFailed: false });
      }
    } catch (error) {
      console.log('Error saving note:', error);
      // Standalone has no save bridge, so a throw there is expected; only the
      // embedded editor can lose work the user believes is saved.
      if (window.parent !== window) {
        this.setState({ saveFailed: true });
      }
    }
  };

  handleInsertSample = () => {
    this.handleTextChange(SAMPLE_HTTP_TEXT);
  };

  handleSetEnvironment = (environment: string | null) => {
    this.handleTextChange(setActiveEnvironment(this.state.rawText, environment));
  };

  render() {
    if (!this.state.noteReceived) {
      return (
        <div className="note-status" role="status">
          {this.state.waitTimedOut
            ? 'The note was not received from Standard Notes. Close and reopen it, or restart the app.'
            : 'Waiting for the note...'}
        </div>
      );
    }
    return (
      <ErrorBoundary
        rawText={this.state.rawText}
        onRawTextChange={this.saveNote}
        resetKey={this.state.historyEpoch}
      >
        <EditorInternal
          rawText={this.state.rawText}
          httpFile={this.state.httpFile}
          onTextChange={this.handleTextChange}
          onInsertSample={this.handleInsertSample}
          onSetEnvironment={this.handleSetEnvironment}
          activeEnvironment={this.state.httpFile.environment}
          historyEpoch={this.state.historyEpoch}
          saveFailed={this.state.saveFailed}
        />
      </ErrorBoundary>
    );
  }
}
