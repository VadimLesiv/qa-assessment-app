import { Fragment, useCallback, useEffect, useState } from 'react';
import type { DragEvent, KeyboardEvent } from 'react';
import type { Card, CardType, ImportPreview, Section, SectionTrack, SubSection, Track } from '@qa/shared';
import { api, ApiRequestError } from '../lib/api';
import { plural, trackPillStyle } from '../lib/format';
import { moveCard, moveDeck, moveSection } from '../lib/reorder';
import { ConfirmDialog, Modal } from '../components/Modal';
import { Empty, ErrorBanner, Loading } from '../components/States';
import { RichTextEditor } from '../components/RichTextEditor';
import { hasContent, htmlToText, sanitizeHtml, toHtml } from '../lib/richtext';
import { useCelebration } from '../components/Celebration';
import { useToast } from '../components/Toast';

type SectionDraft = { id?: string; name: string; track: SectionTrack; description: string; icon: string; accent: string };
type TrackDraft = { id?: string; name: string; blurb: string; icon: string; color: string };
type DeckDraft = { id?: string; sectionId: string; name: string; description: string };
type CardDraft = {
  id?: string;
  type: CardType;
  front: string;
  back: string;
  hadBullets?: boolean;
  /** Quiz only. */
  options: string[];
  correctIndex: number;
  explanation: string;
};

const MIN_QUIZ_OPTIONS = 2;
const MAX_QUIZ_OPTIONS = 6;

const emptyCard = (type: CardType = 'TEXT'): CardDraft => ({
  type,
  front: '',
  back: '',
  options: ['', ''],
  correctIndex: 0,
  explanation: '',
});

/** A quiz card is savable with a question, 2-6 filled answers and a valid correct pick. */
const quizReady = (d: CardDraft) =>
  hasContent(d.front) &&
  d.options.length >= MIN_QUIZ_OPTIONS &&
  d.options.every((o) => o.trim().length > 0) &&
  d.correctIndex >= 0 &&
  d.correctIndex < d.options.length;

/** What the user picked up. Decks remember their origin so a move can be named. */
type Drag =
  | { kind: 'section'; id: string; track: SectionTrack }
  | { kind: 'deck'; id: string; sectionId: string }
  | { kind: 'card'; id: string };

/** Where it would land: an insertion slot in the section list or in a deck list. */
type DropHint =
  | { kind: 'section'; track: SectionTrack; index: number }
  | { kind: 'deck'; sectionId: string; index: number };

const ACCENTS = ['#2f8fa5', '#4fc3b0', '#f08a7a', '#e0a526', '#6aa8d8', '#9b8bd6', '#5bb98c'];
const ICONS = ['📘', '🧭', '📋', '🔄', '🎯', '🤖', '🔌', '🧪', '🧠', '🚀', '🛡️', '⚙️'];

const emptyTrack = (): TrackDraft => ({ name: '', blurb: '', icon: '📚', color: '#2f8fa5' });

const emptySection = (track: SectionTrack = 'PROCESS'): SectionDraft => ({
  name: '',
  track,
  description: '',
  icon: '📘',
  accent: '#2f8fa5',
});

export function ManagePage() {
  const [sections, setSections] = useState<Section[] | null>(null);
  const [tracks, setTracks] = useState<Track[]>([]);
  const [trackDraft, setTrackDraft] = useState<TrackDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [sectionDraft, setSectionDraft] = useState<SectionDraft | null>(null);
  const [deckDraft, setDeckDraft] = useState<DeckDraft | null>(null);
  const [cardDraft, setCardDraft] = useState<CardDraft | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; description: string; run: () => Promise<void> } | null>(null);

  /** The deck whose cards are currently open in the editor panel. */
  const [openDeck, setOpenDeck] = useState<{ deck: SubSection; cards: Card[] } | null>(null);
  const [importTarget, setImportTarget] = useState<SubSection | null>(null);

  const [drag, setDrag] = useState<Drag | null>(null);
  const [hint, setHint] = useState<DropHint | null>(null);
  /** Insertion slot (between cards) in the open deck's card list. */
  const [cardHint, setCardHint] = useState<number | null>(null);

  const toast = useToast();

  const reload = useCallback(async () => {
    try {
      const [sectionsData, tracksData] = await Promise.all([api.listSections(), api.listTracks()]);
      setSections(sectionsData);
      setTracks(tracksData);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : 'Could not load the curriculum');
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  /** Wraps a mutation with busy state, error toasts and a refresh. */
  const run = async (action: () => Promise<void>, successMessage?: string) => {
    setBusy(true);
    try {
      await action();
      await reload();
      if (successMessage) toast.info(successMessage);
    } catch (err) {
      toast.error(err instanceof ApiRequestError ? err.fieldSummary : 'The change could not be saved');
    } finally {
      setBusy(false);
    }
  };

  const refreshOpenDeck = async (deckId: string) => {
    const cards = await api.listCards(deckId, { manage: true });
    setOpenDeck((current) => (current && current.deck.id === deckId ? { ...current, cards } : current));
  };

  /* ---------------------------------------------------------------- */
  /* Drag & drop reordering                                            */
  /* ---------------------------------------------------------------- */

  const clearDrag = () => {
    setDrag(null);
    setHint(null);
    setCardHint(null);
  };

  /**
   * Paints the new order straight away and rolls back if the server rejects it,
   * so a drag never leaves the list looking like it snapped back for no reason.
   */
  const commitOrder = async (next: Section[], save: () => Promise<void>, message: string) => {
    const previous = sections;
    setSections(next);
    try {
      await save();
      toast.info(message);
    } catch (err) {
      setSections(previous);
      toast.error(err instanceof ApiRequestError ? err.fieldSummary : 'The new order could not be saved');
    }
  };

  /** Sections only reorder within their own track, so indexes are per-track. */
  const sectionsOf = (trackKey: SectionTrack) => (sections ?? []).filter((s) => s.track === trackKey);

  const applySectionMove = (sectionId: string, trackKey: SectionTrack, insertAt: number) => {
    if (!sections) return;
    const move = moveSection(sectionsOf(trackKey), sectionId, insertAt);
    if (!move) return;
    const others = sections.filter((s) => s.track !== trackKey);
    void commitOrder([...others, ...move.sections], () => api.reorderSections(move.ids), 'Section order saved');
  };

  const applyDeckMove = (deckId: string, fromSectionId: string, toSectionId: string, insertAt: number) => {
    if (!sections) return;
    const move = moveDeck(sections, deckId, toSectionId, insertAt);
    if (!move) return;
    void commitOrder(
      move.sections,
      () => api.reorderSubSections(move.groups),
      fromSectionId === toSectionId ? 'Deck order saved' : 'Deck moved to another section',
    );
  };

  const applyCardMove = (cardId: string, insertAt: number) => {
    if (!openDeck) return;
    const move = moveCard(openDeck.cards, cardId, insertAt);
    if (!move) return;

    const deckId = openDeck.deck.id;
    const previous = openDeck.cards;
    setOpenDeck({ ...openDeck, cards: move.cards });
    api
      .reorderCards(deckId, move.ids)
      .then(() => toast.info('Card order saved'))
      .catch((err: unknown) => {
        setOpenDeck((current) => (current && current.deck.id === deckId ? { ...current, cards: previous } : current));
        toast.error(err instanceof ApiRequestError ? err.fieldSummary : 'The new order could not be saved');
      });
  };

  const onCardDragOver = (event: DragEvent<HTMLElement>, index: number) => {
    if (drag?.kind !== 'card') return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    setCardHint(insertIndexFor(event, index));
  };

  const onCardDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    if (drag?.kind === 'card' && cardHint !== null) applyCardMove(drag.id, cardHint);
    clearDrag();
  };

  const nudgeCard = (cardId: string, delta: -1 | 1) => {
    if (!openDeck) return;
    const from = openDeck.cards.findIndex((c) => c.id === cardId);
    if (from + delta < 0 || from + delta >= openDeck.cards.length) return;
    applyCardMove(cardId, delta === -1 ? from - 1 : from + 2);
  };

  const startDrag = (event: DragEvent<HTMLElement>, next: Drag) => {
    event.dataTransfer.effectAllowed = 'move';
    // Firefox will not start a drag unless the payload carries something.
    event.dataTransfer.setData('text/plain', next.id);
    // Drag the whole row rather than the little handle that was grabbed.
    const root = event.currentTarget.closest<HTMLElement>('[data-drag-root]');
    if (root) event.dataTransfer.setDragImage(root, 24, 24);
    setDrag(next);
  };

  /** Which half of the hovered row the pointer is in decides before vs. after. */
  const insertIndexFor = (event: DragEvent<HTMLElement>, index: number) => {
    const box = event.currentTarget.getBoundingClientRect();
    return event.clientY < box.top + box.height / 2 ? index : index + 1;
  };

  /** Anywhere on a section: reorders sections, or appends a dragged deck to it. */
  const onSectionDragOver = (event: DragEvent<HTMLElement>, section: Section, index: number) => {
    if (!drag || drag.kind === 'card') return;
    if (drag.kind === 'section' && drag.track !== section.track) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    if (drag.kind === 'section') {
      setHint({ kind: 'section', track: section.track, index: insertIndexFor(event, index) });
    }
    else setHint({ kind: 'deck', sectionId: section.id, index: (section.subSections ?? []).length });
  };

  /** A deck row is a finer target than its section, so it stops the bubble. */
  const onDeckDragOver = (event: DragEvent<HTMLElement>, sectionId: string, index: number) => {
    if (drag?.kind !== 'deck') return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'move';
    setHint({ kind: 'deck', sectionId, index: insertIndexFor(event, index) });
  };

  const onDrop = (event: DragEvent<HTMLElement>) => {
    event.preventDefault();
    if (drag?.kind === 'section' && hint?.kind === 'section') applySectionMove(drag.id, drag.track, hint.index);
    else if (drag?.kind === 'deck' && hint?.kind === 'deck') {
      applyDeckMove(drag.id, drag.sectionId, hint.sectionId, hint.index);
    }
    clearDrag();
  };

  /**
   * Keyboard equivalent of a drag. Insertion slots sit between items, so moving
   * down one place means inserting two slots along.
   */
  const nudgeSection = (sectionId: string, trackKey: SectionTrack, delta: -1 | 1) => {
    const list = sectionsOf(trackKey);
    const from = list.findIndex((s) => s.id === sectionId);
    if (from + delta < 0 || from + delta >= list.length) return;
    applySectionMove(sectionId, trackKey, delta === -1 ? from - 1 : from + 2);
  };

  /** Past either end of its own section, a deck spills into the neighbouring one. */
  const nudgeDeck = (deckId: string, sectionId: string, delta: -1 | 1) => {
    if (!sections) return;
    const current = sections.find((s) => s.id === sectionId);
    if (!current) return;
    const siblings = sectionsOf(current.track);
    const sectionIndex = siblings.findIndex((s) => s.id === sectionId);
    const decks = current.subSections ?? [];
    const from = decks.findIndex((d) => d.id === deckId);
    const to = from + delta;

    if (to >= 0 && to < decks.length) {
      applyDeckMove(deckId, sectionId, sectionId, delta === -1 ? from - 1 : from + 2);
      return;
    }

    const neighbour = siblings[sectionIndex + delta];
    if (!neighbour) return;
    applyDeckMove(deckId, sectionId, neighbour.id, delta === -1 ? (neighbour.subSections ?? []).length : 0);
  };

  const onHandleKeyDown = (event: KeyboardEvent<HTMLElement>, move: (delta: -1 | 1) => void) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    move(event.key === 'ArrowUp' ? -1 : 1);
  };

  if (error) {
    return (
      <main className="page">
        <ErrorBanner message={error} />
      </main>
    );
  }

  if (!sections) return <Loading label="Loading curriculum…" />;

  return (
    <main className="page">
      <div className="page-header">
        <div>
          <h1 className="page-title">Manage content</h1>
          <p className="page-subtitle">
            Build your own curriculum: create sections and decks, write flashcards by hand, or import an
            existing PowerPoint presentation and turn every slide into a card. Drag the ⠿ handles to
            reorder sections and decks, or to move a deck into another section.
          </p>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <button type="button" className="btn" onClick={() => setTrackDraft(emptyTrack())}>
            ＋ New track
          </button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => setSectionDraft(emptySection(tracks[0]?.key))}
          >
            ＋ New section
          </button>
        </div>
      </div>

      {sections.length === 0 ? (
        <Empty icon="📚" title="No sections yet">
          <button type="button" className="btn btn--primary btn--sm" onClick={() => setSectionDraft(emptySection(tracks[0]?.key))}>
            Create your first section
          </button>
        </Empty>
      ) : (
        <div
          className="stack"
          style={{ gap: 20 }}
          // Keeps the gaps between panels droppable: the last hint still stands,
          // so a release there lands where the drop line says it will.
          onDragOver={(e) => drag && drag.kind !== 'card' && e.preventDefault()}
          onDrop={onDrop}
        >
          {tracks.map((track) => {
            const trackSections = sectionsOf(track.key);
            return (
              <section
                key={track.key}
                className="track-band"
                data-track={track.key}
                style={{ '--track-color': track.color ?? 'var(--accent)' } as React.CSSProperties}
              >
                <div className="track-band-head">
                  <span aria-hidden="true">{track.icon ?? '📚'}</span>
                  <h2 className="track-band-title">{track.name}</h2>
                  <span className="pill" style={trackPillStyle(track.color)}>
                    {plural(trackSections.length, 'section')}
                  </span>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="btn btn--sm"
                    onClick={() => setSectionDraft(emptySection(track.key))}
                  >
                    ＋ Section
                  </button>
                  <button
                    type="button"
                    className="btn btn--sm"
                    aria-label={`Edit track ${track.name}`}
                    onClick={() =>
                      setTrackDraft({
                        id: track.id,
                        name: track.name,
                        blurb: track.blurb ?? '',
                        icon: track.icon ?? '📚',
                        color: track.color ?? '#2f8fa5',
                      })
                    }
                  >
                    ✎ Track
                  </button>
                  {trackSections.length === 0 && (
                    <button
                      type="button"
                      className="btn btn--danger btn--sm"
                      aria-label={`Delete track ${track.name}`}
                      onClick={() =>
                        setConfirm({
                          title: `Delete the "${track.name}" track?`,
                          description: 'The track is empty, so no sections are affected.',
                          run: () => api.deleteTrack(track.id),
                        })
                      }
                    >
                      🗑
                    </button>
                  )}
                </div>

                {trackSections.length === 0 ? (
                  <p className="field-hint">No sections in this track yet.</p>
                ) : (
                  trackSections.map((section, sectionIndex) => (
                  <div
                    key={section.id}
                    data-drag-root
                    data-section-name={section.name}
                    className={[
                      'panel',
                      'sortable',
                      drag?.kind === 'section' && drag.id === section.id ? 'is-dragging' : '',
                      hint?.kind === 'section' && hint.track === section.track && hint.index === sectionIndex
                          ? 'is-drop-before'
                          : '',
                      hint?.kind === 'section' &&
                        hint.track === section.track &&
                        hint.index === trackSections.length &&
                        sectionIndex === trackSections.length - 1
                        ? 'is-drop-after'
                        : '',
                      hint?.kind === 'deck' && hint.sectionId === section.id ? 'is-drop-into' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    onDragOver={(e) => onSectionDragOver(e, section, sectionIndex)}
                    onDragEnd={clearDrag}
                  >
                    <div className="row" style={{ alignItems: 'flex-start' }}>
                      <DragHandle
                        label={`Reorder section ${section.name}`}
                        onDragStart={(e) => startDrag(e, { kind: 'section', id: section.id, track: section.track })}
                        onDragEnd={clearDrag}
                        onKeyDown={(e) => onHandleKeyDown(e, (delta) => nudgeSection(section.id, section.track, delta))}
                      />
                      <span className="tile-icon" aria-hidden="true">
                        {section.icon ?? '📘'}
                      </span>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div className="row" style={{ gap: 9 }}>
                          <span style={{ fontWeight: 800, fontSize: 17 }}>{section.name}</span>
                          <span className="pill" style={trackPillStyle(track.color)}>
                              {track.name}
                            </span>
                        </div>
                        {section.description && <div className="tile-desc">{section.description}</div>}
                      </div>

                      <div className="row" style={{ gap: 7 }}>
                        <button
                          type="button"
                          className="btn btn--sm"
                          onClick={() =>
                            setSectionDraft({
                              id: section.id,
                              name: section.name,
                              track: section.track,
                              description: section.description ?? '',
                              icon: section.icon ?? '📘',
                              accent: section.accent ?? '#2f8fa5',
                            })
                          }
                        >
                          ✎ Rename
                        </button>
                        <button
                          type="button"
                          className="btn btn--sm"
                          onClick={() => setDeckDraft({ sectionId: section.id, name: '', description: '' })}
                        >
                          ＋ Deck
                        </button>
                        <button
                          type="button"
                          className="btn btn--danger btn--sm"
                          onClick={() =>
                            setConfirm({
                              title: `Delete "${section.name}"?`,
                              description: `This permanently removes the section, its ${section.subSections?.length ?? 0} deck(s), every card inside them, and all related progress. This cannot be undone.`,
                              run: async () => {
                                await api.deleteSection(section.id);
                                if (openDeck && section.subSections?.some((s) => s.id === openDeck.deck.id)) {
                                  setOpenDeck(null);
                                }
                              },
                            })
                          }
                        >
                          🗑
                        </button>
                      </div>
                    </div>

                    <div className="stack" style={{ marginTop: 16, gap: 9 }}>
                      {(section.subSections ?? []).length === 0 ? (
                        <p className="field-hint">No decks in this section yet — drop one here to move it in.</p>
                      ) : (
                        section.subSections!.map((deck, deckIndex) => (
                          <Fragment key={deck.id}>
                            <div
                              data-drag-root
                              data-deck-name={deck.name}
                              className={[
                                'deck-row',
                                'sortable',
                                drag?.kind === 'deck' && drag.id === deck.id ? 'is-dragging' : '',
                                hint?.kind === 'deck' && hint.sectionId === section.id && hint.index === deckIndex
                                  ? 'is-drop-before'
                                  : '',
                                hint?.kind === 'deck' &&
                                hint.sectionId === section.id &&
                                hint.index === section.subSections!.length &&
                                deckIndex === section.subSections!.length - 1
                                  ? 'is-drop-after'
                                  : '',
                              ]
                                .filter(Boolean)
                                .join(' ')}
                              style={{ padding: '12px 15px' }}
                              onDragOver={(e) => onDeckDragOver(e, section.id, deckIndex)}
                              onDragEnd={clearDrag}
                            >
                              <DragHandle
                                label={`Reorder deck ${deck.name}`}
                                onDragStart={(e) => startDrag(e, { kind: 'deck', id: deck.id, sectionId: section.id })}
                                onDragEnd={clearDrag}
                                onKeyDown={(e) => onHandleKeyDown(e, (delta) => nudgeDeck(deck.id, section.id, delta))}
                              />
                              <div className="deck-row-body">
                                <div className="deck-row-name" style={{ fontSize: 15 }}>
                                  {deck.name}
                                </div>
                                <div className="deck-row-meta">
                                  🃏 {plural(deck.cardCount ?? 0, 'card')} · 🎯{' '}
                                  {plural(deck.quizQuestionCount ?? 0, 'question')}
                                </div>
                              </div>

                              <div className="row" style={{ gap: 6 }}>
                                <button
                                  type="button"
                                  className="btn btn--sm"
                                  onClick={async () => {
                                    if (openDeck?.deck.id === deck.id) {
                                      setOpenDeck(null);
                                      return;
                                    }
                                    const cards = await api.listCards(deck.id, { manage: true });
                                    setOpenDeck({ deck, cards });
                                  }}
                                >
                                  Cards {openDeck?.deck.id === deck.id ? '▴' : '▾'}
                                </button>
                                <button type="button" className="btn btn--sm" onClick={() => setImportTarget(deck)}>
                                  📥 Import
                                </button>
                                <button
                                  type="button"
                                  className="btn btn--sm"
                                  onClick={() =>
                                    setDeckDraft({
                                      id: deck.id,
                                      sectionId: section.id,
                                      name: deck.name,
                                      description: deck.description ?? '',
                                    })
                                  }
                                >
                                  ✎
                                </button>
                                <button
                                  type="button"
                                  className="btn btn--danger btn--sm"
                                  onClick={() =>
                                    setConfirm({
                                      title: `Delete "${deck.name}"?`,
                                      description: `This removes the deck and all ${deck.cardCount ?? 0} of its cards permanently.`,
                                      run: async () => {
                                        await api.deleteSubSection(deck.id);
                                        if (openDeck?.deck.id === deck.id) setOpenDeck(null);
                                      },
                                    })
                                  }
                                >
                                  🗑
                                </button>
                              </div>
                            </div>
        {openDeck?.deck.id === deck.id && (
          <div className="panel" style={{ marginTop: 0 }}>
            <div className="row">
              <h2 style={{ fontSize: 19, fontWeight: 800 }}>Cards in “{openDeck.deck.name}”</h2>
              <span className="spacer" />
              <button
                type="button"
                className="btn btn--primary btn--sm"
                onClick={() => setCardDraft(emptyCard())}
              >
                ＋ Add card
              </button>
              <button type="button" className="btn btn--ghost btn--sm" onClick={() => setOpenDeck(null)}>
                ✕ Close
              </button>
            </div>
  
            {openDeck.cards.length === 0 ? (
              <p className="field-hint" style={{ marginTop: 14 }}>
                No cards yet — add one by hand or import a .pptx deck.
              </p>
            ) : (
              <div
                className="stack"
                style={{ marginTop: 16, gap: 9 }}
                // Keeps the gaps between rows droppable, as for sections and decks.
                onDragOver={(e) => drag?.kind === 'card' && e.preventDefault()}
                onDrop={onCardDrop}
              >
                {openDeck.cards.map((card, i) => (
                  <div
                    key={card.id}
                    data-drag-root
                    data-card-front={htmlToText(card.front)}
                    className={[
                      'deck-row',
                      'sortable',
                      drag?.kind === 'card' && drag.id === card.id ? 'is-dragging' : '',
                      cardHint === i ? 'is-drop-before' : '',
                      cardHint === openDeck.cards.length && i === openDeck.cards.length - 1 ? 'is-drop-after' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    style={{ padding: '12px 15px' }}
                    onDragOver={(e) => onCardDragOver(e, i)}
                    onDragEnd={clearDrag}
                  >
                    <DragHandle
                      label={`Reorder card ${htmlToText(card.front)}`}
                      onDragStart={(e) => startDrag(e, { kind: 'card', id: card.id })}
                      onDragEnd={clearDrag}
                      onKeyDown={(e) => onHandleKeyDown(e, (delta) => nudgeCard(card.id, delta))}
                    />
                    <span style={{ color: 'var(--text-3)', fontWeight: 700, minWidth: 26 }}>{i + 1}</span>
                    <div className="deck-row-body">
                      <div className="deck-row-name" style={{ fontSize: 14 }}>
                        {card.type === 'QUIZ' && <span className="card-type-badge">Quiz</span>}
                        {htmlToText(card.front)}
                      </div>
                      <div className="deck-row-meta">
                        {card.type === 'QUIZ' ? (
                          <>
                            {card.options.length} answers · correct: {card.options[card.correctIndex ?? 0]}
                          </>
                        ) : (
                          <>
                            {htmlToText(card.back).slice(0, 110)}
                            {htmlToText(card.back).length > 110 ? '…' : ''}
                          </>
                        )}
                      </div>
                    </div>
                    <div className="row" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn--sm"
                        onClick={() =>
                          setCardDraft({
                            ...emptyCard(card.type),
                            id: card.id,
                            front: toHtml(card.front),
                            // Bullets are no longer edited separately; fold any into the back.
                            back: card.bullets.length
                              ? `${toHtml(card.back)}<ul>${card.bullets
                                  .map((b) => `<li>${b.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</li>`)
                                  .join('')}</ul>`
                              : toHtml(card.back),
                            hadBullets: card.bullets.length > 0,
                            ...(card.type === 'QUIZ'
                              ? {
                                  options: card.options.length ? card.options : ['', ''],
                                  correctIndex: card.correctIndex ?? 0,
                                  explanation: toHtml(card.explanation ?? ''),
                                }
                              : {}),
                          })
                        }
                      >
                        ✎
                      </button>
                      <button
                        type="button"
                        className="btn btn--danger btn--sm"
                        onClick={() =>
                          setConfirm({
                            title: 'Delete this card?',
                            description: htmlToText(card.front),
                            run: async () => {
                              await api.deleteCard(card.id);
                              await refreshOpenDeck(openDeck.deck.id);
                            },
                          })
                        }
                      >
                        🗑
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
                          </Fragment>
                        ))
                      )}
                    </div>
                  </div>
                  ))
                )}
              </section>
            );
          })}
        </div>
      )}


      {/* ---------------------------------------------------------------- */}
      {/* Modals                                                            */}
      {/* ---------------------------------------------------------------- */}

      {sectionDraft && (
        <SectionModal
          draft={sectionDraft}
          tracks={tracks}
          busy={busy}
          onChange={setSectionDraft}
          onClose={() => setSectionDraft(null)}
          onSave={() =>
            void run(async () => {
              const payload = {
                name: sectionDraft.name,
                track: sectionDraft.track,
                description: sectionDraft.description || null,
                icon: sectionDraft.icon,
                accent: sectionDraft.accent,
              };
              if (sectionDraft.id) await api.updateSection(sectionDraft.id, payload);
              else await api.createSection(payload);
              setSectionDraft(null);
            }, sectionDraft.id ? 'Section updated' : 'Section created')
          }
        />
      )}

      {trackDraft && (
        <TrackModal
          draft={trackDraft}
          busy={busy}
          onChange={setTrackDraft}
          onClose={() => setTrackDraft(null)}
          onSave={() =>
            void run(async () => {
              const payload = {
                name: trackDraft.name,
                blurb: trackDraft.blurb || null,
                icon: trackDraft.icon,
                color: trackDraft.color,
              };
              if (trackDraft.id) await api.updateTrack(trackDraft.id, payload);
              else await api.createTrack(payload);
              setTrackDraft(null);
            }, trackDraft.id ? 'Track updated' : 'Track created')
          }
        />
      )}

      {deckDraft && (
        <Modal
          title={deckDraft.id ? 'Edit deck' : 'New deck'}
          description="Decks are the sub-sections inside a section. Each one holds its own cards and quiz."
          onClose={() => setDeckDraft(null)}
          footer={
            <>
              <button type="button" className="btn btn--ghost" onClick={() => setDeckDraft(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy || !deckDraft.name.trim()}
                onClick={() =>
                  void run(async () => {
                    const payload = { name: deckDraft.name, description: deckDraft.description || null };
                    if (deckDraft.id) await api.updateSubSection(deckDraft.id, payload);
                    else await api.createSubSection(deckDraft.sectionId, payload);
                    setDeckDraft(null);
                  }, deckDraft.id ? 'Deck updated' : 'Deck created')
                }
              >
                {busy ? 'Saving…' : 'Save'}
              </button>
            </>
          }
        >
          <div className="stack">
            <label className="field">
              <span className="field-label">Deck name</span>
              <input
                className="input"
                value={deckDraft.name}
                autoFocus
                placeholder="e.g. Boundary Value Analysis"
                onChange={(e) => setDeckDraft({ ...deckDraft, name: e.target.value })}
              />
            </label>
            <label className="field">
              <span className="field-label">Description (optional)</span>
              <textarea
                className="textarea"
                value={deckDraft.description}
                onChange={(e) => setDeckDraft({ ...deckDraft, description: e.target.value })}
              />
            </label>
          </div>
        </Modal>
      )}

      {cardDraft && openDeck && (
        <Modal
          title={cardDraft.id ? 'Edit card' : 'New card'}
          description="The front is the prompt the learner sees first. The back is revealed on the flip."
          onClose={() => setCardDraft(null)}
          footer={
            <>
              <button type="button" className="btn btn--ghost" onClick={() => setCardDraft(null)}>
                Cancel
              </button>
              <button
                type="button"
                className="btn btn--primary"
                disabled={
                  busy ||
                  (cardDraft.type === 'QUIZ'
                    ? !quizReady(cardDraft)
                    : !hasContent(cardDraft.front) || !hasContent(cardDraft.back))
                }
                onClick={() =>
                  void run(async () => {
                    const isQuiz = cardDraft.type === 'QUIZ';
                    const quizFields = {
                      options: cardDraft.options.map((o) => o.trim()),
                      correctIndex: cardDraft.correctIndex,
                      explanation: hasContent(cardDraft.explanation) ? sanitizeHtml(cardDraft.explanation) : null,
                    };
                    const payload = isQuiz
                      ? { front: sanitizeHtml(cardDraft.front), ...quizFields }
                      : {
                          front: sanitizeHtml(cardDraft.front),
                          back: sanitizeHtml(cardDraft.back),
                          ...(cardDraft.hadBullets ? { bullets: [] } : {}),
                        };
                    if (cardDraft.id) await api.updateCard(cardDraft.id, payload);
                    else await api.createCard(openDeck.deck.id, { type: cardDraft.type, ...payload });
                    await refreshOpenDeck(openDeck.deck.id);
                    setCardDraft(null);
                  }, cardDraft.id ? 'Card updated' : 'Card added')
                }
              >
                {busy ? 'Saving…' : 'Save card'}
              </button>
            </>
          }
        >
          <div className="stack">
            {!cardDraft.id && (
              <div className="field">
                <span className="field-label">Card type</span>
                <div className="card-type-picker" role="radiogroup" aria-label="Card type">
                  {(['TEXT', 'QUIZ'] as const).map((t) => (
                    <label key={t} className={`card-type-option${cardDraft.type === t ? ' is-selected' : ''}`}>
                      <input
                        type="radio"
                        name="card-type"
                        value={t}
                        checked={cardDraft.type === t}
                        onChange={() => setCardDraft((d) => (d ? { ...d, type: t } : d))}
                      />
                      {t === 'TEXT' ? 'Text' : 'Quiz'}
                    </label>
                  ))}
                </div>
              </div>
            )}

            {cardDraft.type === 'QUIZ' ? (
              <>
                <div className="field">
                  <span className="field-label">Question</span>
                  <RichTextEditor
                    label="Question"
                    value={cardDraft.front}
                    autoFocus
                    placeholder="Which technique tests the edges of each partition?"
                    onChange={(front) => setCardDraft((d) => (d ? { ...d, front } : d))}
                  />
                </div>
                <div className="field">
                  <span className="field-label">Answers — select the correct one</span>
                  <div className="stack" style={{ gap: 8 }}>
                    {cardDraft.options.map((option, i) => (
                      <div key={i} className="row" style={{ gap: 8 }}>
                        <input
                          type="radio"
                          name="correct-option"
                          aria-label={`Mark answer ${i + 1} as correct`}
                          checked={cardDraft.correctIndex === i}
                          onChange={() => setCardDraft((d) => (d ? { ...d, correctIndex: i } : d))}
                        />
                        <input
                          className="input"
                          style={{ flex: 1 }}
                          aria-label={`Answer ${i + 1}`}
                          placeholder={`Answer ${i + 1}`}
                          value={option}
                          maxLength={500}
                          onChange={(e) =>
                            setCardDraft((d) =>
                              d ? { ...d, options: d.options.map((o, j) => (j === i ? e.target.value : o)) } : d,
                            )
                          }
                        />
                        <button
                          type="button"
                          className="btn btn--ghost btn--sm"
                          aria-label={`Remove answer ${i + 1}`}
                          disabled={cardDraft.options.length <= MIN_QUIZ_OPTIONS}
                          onClick={() =>
                            setCardDraft((d) => {
                              if (!d) return d;
                              const options = d.options.filter((_, j) => j !== i);
                              const correctIndex =
                                d.correctIndex === i ? 0 : d.correctIndex > i ? d.correctIndex - 1 : d.correctIndex;
                              return { ...d, options, correctIndex };
                            })
                          }
                        >
                          ✕
                        </button>
                      </div>
                    ))}
                    {cardDraft.options.length < MAX_QUIZ_OPTIONS && (
                      <button
                        type="button"
                        className="btn btn--sm"
                        style={{ alignSelf: 'flex-start' }}
                        onClick={() => setCardDraft((d) => (d ? { ...d, options: [...d.options, ''] } : d))}
                      >
                        ＋ Add answer
                      </button>
                    )}
                  </div>
                </div>
                <div className="field">
                  <span className="field-label">Explanation (optional) — shown after a correct answer</span>
                  <RichTextEditor
                    label="Explanation"
                    value={cardDraft.explanation}
                    placeholder="Why this answer is right…"
                    onChange={(explanation) => setCardDraft((d) => (d ? { ...d, explanation } : d))}
                  />
                </div>
              </>
            ) : (
              <>
                <div className="field">
                  <span className="field-label">Front — the question</span>
                  <RichTextEditor
                    label="Front — the question"
                    value={cardDraft.front}
                    autoFocus
                    placeholder="What is boundary value analysis?"
                    onChange={(front) => setCardDraft((d) => (d ? { ...d, front } : d))}
                  />
                </div>
                <div className="field">
                  <span className="field-label">Back — the answer</span>
                  <RichTextEditor
                    label="Back — the answer"
                    value={cardDraft.back}
                    placeholder="Testing at the edges of each equivalence partition…"
                    onChange={(back) => setCardDraft((d) => (d ? { ...d, back } : d))}
                  />
                </div>
              </>
            )}
          </div>
        </Modal>
      )}

      {importTarget && (
        <ImportModal
          deck={importTarget}
          onClose={() => setImportTarget(null)}
          onDone={async () => {
            setImportTarget(null);
            await reload();
            if (openDeck?.deck.id === importTarget.id) await refreshOpenDeck(importTarget.id);
          }}
        />
      )}

      {confirm && (
        <ConfirmDialog
          title={confirm.title}
          description={confirm.description}
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={() =>
            void run(async () => {
              await confirm.run();
              setConfirm(null);
            }, 'Deleted')
          }
        />
      )}
    </main>
  );
}

/* ------------------------------------------------------------------ */
/* Drag handle                                                         */
/* ------------------------------------------------------------------ */

/**
 * The grab point of a row. Only the handle is draggable, so the buttons and
 * text alongside it keep working normally; arrow keys are the no-mouse route.
 */
function DragHandle({
  label,
  onDragStart,
  onDragEnd,
  onKeyDown,
}: {
  label: string;
  onDragStart: (event: DragEvent<HTMLElement>) => void;
  onDragEnd: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
}) {
  return (
    <span
      className="drag-handle"
      role="button"
      tabIndex={0}
      draggable
      aria-label={label}
      title="Drag to move — or focus and press ↑ / ↓"
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onKeyDown={onKeyDown}
    >
      ⠿
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* Track modal                                                         */
/* ------------------------------------------------------------------ */

function TrackModal({
  draft,
  busy,
  onChange,
  onClose,
  onSave,
}: {
  draft: TrackDraft;
  busy: boolean;
  onChange: (draft: TrackDraft) => void;
  onClose: () => void;
  onSave: () => void;
}) {
  return (
    <Modal
      title={draft.id ? 'Edit track' : 'New track'}
      description="Tracks group sections on the dashboard and here, alongside Process and Technical."
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" onClick={onSave} disabled={busy || !draft.name.trim()}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      <div className="stack">
        <label className="field">
          <span className="field-label">Track name</span>
          <input
            className="input"
            value={draft.name}
            autoFocus
            placeholder="e.g. Soft Skills"
            onChange={(e) => onChange({ ...draft, name: e.target.value })}
          />
        </label>

        <label className="field">
          <span className="field-label">Description (optional)</span>
          <textarea
            className="textarea"
            style={{ minHeight: 64 }}
            value={draft.blurb}
            onChange={(e) => onChange({ ...draft, blurb: e.target.value })}
          />
        </label>

        <div className="field">
          <span className="field-label">Icon</span>
          <div className="row" style={{ gap: 6 }}>
            {ICONS.map((icon) => (
              <button
                key={icon}
                type="button"
                className="btn btn--sm"
                style={{
                  padding: '6px 10px',
                  fontSize: 18,
                  borderColor: draft.icon === icon ? 'var(--accent-bright)' : undefined,
                }}
                onClick={() => onChange({ ...draft, icon })}
                aria-label={`Use icon ${icon}`}
                aria-pressed={draft.icon === icon}
              >
                {icon}
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          <span className="field-label">Colour</span>
          <div className="row" style={{ gap: 8 }}>
            {ACCENTS.map((color) => (
              <button
                key={color}
                type="button"
                aria-label={`Use colour ${color}`}
                aria-pressed={draft.color === color}
                onClick={() => onChange({ ...draft, color })}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: 99,
                  background: color,
                  border: draft.color === color ? '3px solid var(--text-1)' : '2px solid transparent',
                  cursor: 'pointer',
                }}
              />
            ))}
          </div>
        </div>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* Section modal                                                       */
/* ------------------------------------------------------------------ */

function SectionModal({
  draft,
  tracks,
  busy,
  onChange,
  onClose,
  onSave,
}: {
  draft: SectionDraft;
  tracks: Track[];
  busy: boolean;
  onChange: (draft: SectionDraft) => void;
  onClose: () => void;
  onSave: () => void;
}) {
  return (
    <Modal
      title={draft.id ? 'Edit section' : 'New section'}
      description="Sections are the top level of the curriculum. Each one belongs to a track."
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn--ghost" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" onClick={onSave} disabled={busy || !draft.name.trim()}>
            {busy ? 'Saving…' : 'Save'}
          </button>
        </>
      }
    >
      <div className="stack">
        <label className="field">
          <span className="field-label">Section name</span>
          <input
            className="input"
            value={draft.name}
            autoFocus
            placeholder="e.g. Test Design Techniques"
            onChange={(e) => onChange({ ...draft, name: e.target.value })}
          />
        </label>

        <label className="field">
          <span className="field-label">Track</span>
          <select
            className="select"
            value={draft.track}
            onChange={(e) => onChange({ ...draft, track: e.target.value as SectionTrack })}
          >
            {tracks.map((t) => (
              <option key={t.key} value={t.key}>
                {t.name}
              </option>
            ))}
          </select>
        </label>

        <label className="field">
          <span className="field-label">Description (optional)</span>
          <textarea
            className="textarea"
            style={{ minHeight: 64 }}
            value={draft.description}
            onChange={(e) => onChange({ ...draft, description: e.target.value })}
          />
        </label>

        <div className="field">
          <span className="field-label">Icon</span>
          <div className="row" style={{ gap: 6 }}>
            {ICONS.map((icon) => (
              <button
                key={icon}
                type="button"
                className="btn btn--sm"
                style={{
                  padding: '6px 10px',
                  fontSize: 18,
                  borderColor: draft.icon === icon ? 'var(--accent-bright)' : undefined,
                }}
                onClick={() => onChange({ ...draft, icon })}
                aria-label={`Use icon ${icon}`}
                aria-pressed={draft.icon === icon}
              >
                {icon}
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          <span className="field-label">Accent colour</span>
          <div className="row" style={{ gap: 8 }}>
            {ACCENTS.map((accent) => (
              <button
                key={accent}
                type="button"
                onClick={() => onChange({ ...draft, accent })}
                aria-label={`Use accent ${accent}`}
                aria-pressed={draft.accent === accent}
                style={{
                  width: 30,
                  height: 30,
                  borderRadius: '50%',
                  background: accent,
                  cursor: 'pointer',
                  border: draft.accent === accent ? '3px solid var(--text-1)' : '2px solid transparent',
                }}
              />
            ))}
          </div>
        </div>
      </div>
    </Modal>
  );
}

/* ------------------------------------------------------------------ */
/* PowerPoint import modal                                             */
/* ------------------------------------------------------------------ */

function ImportModal({
  deck,
  onClose,
  onDone,
}: {
  deck: SubSection;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [dragging, setDragging] = useState(false);
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const celebrate = useCelebration();

  /** Parse first and show the user what will be created before writing anything. */
  const choose = async (selected: File) => {
    setFile(selected);
    setPreview(null);
    setBusy(true);
    try {
      setPreview(await api.previewImport(deck.id, selected));
    } catch (err) {
      toast.error(err instanceof ApiRequestError ? err.message : 'Could not read that presentation');
      setFile(null);
    } finally {
      setBusy(false);
    }
  };

  const commit = async () => {
    if (!file) return;
    setBusy(true);
    try {
      const result = await api.commitImport(deck.id, file);
      toast.info(`Imported ${result.imported} cards`, `from ${result.slideCount} slides`);
      celebrate.badges(result.newBadges);
      await onDone();
    } catch (err) {
      toast.error(err instanceof ApiRequestError ? err.message : 'Import failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Import a presentation into “${deck.name}”`}
      description="Each slide becomes one flashcard: the slide title is the front, and its bullet points and speaker notes make up the back."
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn--ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" onClick={() => void commit()} disabled={!preview || busy}>
            {busy ? 'Importing…' : `Import ${preview?.cards.length ?? 0} cards`}
          </button>
        </>
      }
    >
      <label
        className={`dropzone${dragging ? ' is-dragging' : ''}`}
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          const dropped = e.dataTransfer.files[0];
          if (dropped) void choose(dropped);
        }}
      >
        <span className="dropzone-icon" aria-hidden="true">
          {file ? '📊' : '📥'}
        </span>
        <strong>{file ? file.name : 'Drop a .pptx file here'}</strong>
        <span className="field-hint">{file ? 'Click to choose a different file' : 'or click to browse'}</span>
        <input
          type="file"
          accept=".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation"
          style={{ display: 'none' }}
          onChange={(e) => {
            const selected = e.target.files?.[0];
            if (selected) void choose(selected);
          }}
        />
      </label>

      {busy && !preview && <p className="field-hint" style={{ marginTop: 14 }}>Reading the presentation…</p>}

      {preview && (
        <div style={{ marginTop: 18 }}>
          <div className="row" style={{ marginBottom: 10 }}>
            <strong style={{ fontSize: 14 }}>Preview</strong>
            <span className="pill">
              {preview.cards.length} cards from {preview.slideCount} slides
            </span>
          </div>
          <div className="stack" style={{ gap: 7, maxHeight: 260, overflowY: 'auto' }}>
            {preview.cards.map((card) => (
              <div key={card.sourceSlide} className="deck-row" style={{ padding: '10px 13px' }}>
                <span style={{ color: 'var(--text-3)', fontWeight: 700, minWidth: 30, fontSize: 12 }}>
                  #{card.sourceSlide}
                </span>
                <div className="deck-row-body">
                  <div className="deck-row-name" style={{ fontSize: 14 }}>
                    {card.front}
                  </div>
                  <div className="deck-row-meta">
                    {card.bullets.length} bullet{card.bullets.length === 1 ? '' : 's'}
                    {card.notes ? ' · has notes' : ''}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </Modal>
  );
}
