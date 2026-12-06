import { Router } from 'express';
import { z } from 'zod';
import { XP_PER_CARD_FLIPPED, XP_PER_CARD_KNOWN, type CardStatus } from '@qa/shared';
import type { Card } from '@prisma/client';
import { prisma } from '../lib/prisma.js';
import { HttpError, asyncHandler } from '../lib/errors.js';
import { parseStringArray, serializeCard } from '../lib/serialize.js';
import { assertValidQuiz, composeQuizBack } from '../lib/quizCard.js';
import { summarize } from '../lib/progress.js';
import { statusMap, statusesFor } from '../lib/progressQuery.js';
import { getProfile, grantXp, recordStudyDay, resolvePlayerId } from '../lib/player.js';
import { award, type BadgeCode } from '../lib/badges.js';

export const cardsRouter = Router();

const updateSchema = z
  .object({
    front: z.string().trim().min(1).max(20000).optional(),
    back: z.string().trim().min(1).max(300000).optional(),
    notes: z.string().trim().max(5000).nullish(),
    bullets: z.array(z.string().trim().max(500)).max(20).optional(),
    order: z.number().int().min(0).optional(),
    // Quiz cards only (ignored on TEXT cards).
    options: z.array(z.string().trim().max(500)).max(6).optional(),
    correctIndex: z.number().int().min(0).optional(),
    explanation: z.string().trim().max(50000).nullish(),
  })
  .refine((v) => Object.keys(v).length > 0, { message: 'Provide at least one field to update' });

const answerSchema = z.object({ selectedIndex: z.number().int().min(0) });

const progressSchema = z.object({
  status: z.enum(['NEW', 'LEARNING', 'KNOWN']),
  /** Set when the update was triggered by the learner flipping the card. */
  flipped: z.boolean().optional(),
});

const reorderSchema = z.object({
  subSectionId: z.string().min(1),
  ids: z
    .array(z.string().min(1))
    .min(1, 'Send at least one card id')
    .refine((ids) => new Set(ids).size === ids.length, 'Card ids must be unique'),
});

async function loadCardOrThrow(id: string) {
  const card = await prisma.card.findUnique({ where: { id } });
  if (!card) throw HttpError.notFound('Card');
  return card;
}

/** GET /api/cards/:id */
cardsRouter.get(
  '/:id',
  asyncHandler(async (req, res) => {
    const playerId = await resolvePlayerId(req);
    const card = await loadCardOrThrow(req.params.id!);
    const map = await statusMap(playerId, [card.id]);
    // `?manage=1` is used by the Manage board so authors can edit quiz answers.
    res.json({ data: serializeCard(card, map.get(card.id) ?? 'NEW', req.query.manage === '1') });
  }),
);

/**
 * PUT /api/cards/reorder
 * Persists a drag-and-drop reshuffle inside one deck: each card's `order` is set
 * to its position in `ids`. Declared before `/:id` so "reorder" is not read as
 * a card id.
 */
cardsRouter.put(
  '/reorder',
  asyncHandler(async (req, res) => {
    const { subSectionId, ids } = reorderSchema.parse(req.body);

    const found = await prisma.card.findMany({ where: { id: { in: ids }, subSectionId }, select: { id: true } });
    if (found.length !== ids.length) throw HttpError.badRequest('One or more cards are not in this deck');

    await prisma.$transaction(ids.map((id, index) => prisma.card.update({ where: { id }, data: { order: index } })));

    res.status(204).end();
  }),
);

/** PUT /api/cards/:id - edit a flashcard's content or position. */
cardsRouter.put(
  '/:id',
  asyncHandler(async (req, res) => {
    const input = updateSchema.parse(req.body);
    const existing = await loadCardOrThrow(req.params.id!);

    let quizData: { front: string; back: string; options: string; correctIndex: number; explanation: string | null } | null = null;
    if (existing.type === 'QUIZ') {
      // Merge with what is stored, validate, and recompose the back from the parts.
      const front = input.front ?? existing.front;
      const options = input.options ?? parseStringArray(existing.options);
      const correctIndex = input.correctIndex ?? existing.correctIndex;
      const explanation = input.explanation !== undefined ? (input.explanation ?? null) : existing.explanation;
      assertValidQuiz(options, correctIndex);
      quizData = {
        front,
        back: composeQuizBack(front, options, correctIndex, explanation),
        options: JSON.stringify(options),
        correctIndex,
        explanation,
      };
    }

    const card = await prisma.card.update({
      where: { id: existing.id },
      data: {
        ...(input.front !== undefined ? { front: input.front } : {}),
        ...(input.back !== undefined && !quizData ? { back: input.back } : {}),
        ...(input.notes !== undefined ? { notes: input.notes ?? null } : {}),
        ...(input.bullets !== undefined ? { bullets: JSON.stringify(input.bullets) } : {}),
        ...(input.order !== undefined ? { order: input.order } : {}),
        ...(quizData ?? {}),
      },
    });

    res.json({ data: serializeCard(card, undefined, true) });
  }),
);

/** DELETE /api/cards/:id */
cardsRouter.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const existing = await loadCardOrThrow(req.params.id!);
    await prisma.card.delete({ where: { id: existing.id } });
    res.status(204).end();
  }),
);

/**
 * PUT /api/cards/:id/progress
 *
 * Idempotent by design: re-sending the same status does not re-award XP, so a
 * flaky network or a double-click cannot inflate the score.
 */
cardsRouter.put(
  '/:id/progress',
  asyncHandler(async (req, res) => {
    const input = progressSchema.parse(req.body);
    const playerId = await resolvePlayerId(req);
    const card = await loadCardOrThrow(req.params.id!);

    // A quiz card is only passed by answering it correctly (POST /:id/answer).
    if (card.type === 'QUIZ' && input.status === 'KNOWN') {
      throw HttpError.badRequest('Quiz cards can only be passed by answering correctly');
    }

    res.json({ data: await applyProgress(playerId, card, input.status, input.flipped) });
  }),
);

/**
 * POST /api/cards/:id/answer
 * Server-side grading for QUIZ cards. A wrong answer returns only `correct:false`
 * (no index, back or explanation); a correct one marks the card KNOWN and reveals
 * the back.
 */
cardsRouter.post(
  '/:id/answer',
  asyncHandler(async (req, res) => {
    const { selectedIndex } = answerSchema.parse(req.body);
    const playerId = await resolvePlayerId(req);
    const card = await loadCardOrThrow(req.params.id!);

    if (card.type !== 'QUIZ' || card.correctIndex === null) throw HttpError.badRequest('This card is not a quiz card');
    const options = parseStringArray(card.options);
    if (selectedIndex >= options.length) throw HttpError.badRequest('selectedIndex is out of range');

    const correct = selectedIndex === card.correctIndex;
    const before = await prisma.cardProgress.findUnique({
      where: { playerId_cardId: { playerId, cardId: card.id } },
    });

    // A wrong guess never demotes a passed card; it only moves a NEW card to LEARNING.
    const status = correct ? 'KNOWN' : before?.status === 'KNOWN' ? 'KNOWN' : 'LEARNING';
    const progress = await applyProgress(playerId, card, status, true);
    const { cardId: _cardId, flips: _flips, ...rest } = progress;

    res.json({
      data: correct
        ? { ...rest, correct: true, correctIndex: card.correctIndex, back: card.back, explanation: card.explanation }
        : { ...rest, correct: false },
    });
  }),
);

/** Upserts a player's progress on a card and returns XP, deck ring, profile and badges. */
async function applyProgress(playerId: string, card: Card, status: CardStatus, flipped?: boolean) {
  const before = await prisma.cardProgress.findUnique({
    where: { playerId_cardId: { playerId, cardId: card.id } },
  });

  const isFirstFlip = !before && flipped;
  const newlyKnown = status === 'KNOWN' && before?.status !== 'KNOWN';

  const progress = await prisma.cardProgress.upsert({
    where: { playerId_cardId: { playerId, cardId: card.id } },
    create: {
      playerId,
      cardId: card.id,
      status,
      flips: flipped ? 1 : 0,
    },
    update: {
      status,
      ...(flipped ? { flips: { increment: 1 } } : {}),
      lastSeenAt: new Date(),
    },
  });

  await recordStudyDay(playerId);

  let xpEarned = 0;
  if (isFirstFlip) xpEarned += XP_PER_CARD_FLIPPED;
  if (newlyKnown) xpEarned += XP_PER_CARD_KNOWN;
  if (xpEarned > 0) await grantXp(playerId, xpEarned);

  // Recompute the deck so the client can update its ring without a refetch.
  const siblings = await prisma.card.findMany({
    where: { subSectionId: card.subSectionId },
    select: { id: true },
  });
  const ids = siblings.map((c) => c.id);
  const map = await statusMap(playerId, ids);
  const deckProgress = summarize(statusesFor(ids, map), ids.length);

  const codes: BadgeCode[] = [];
  if (flipped) codes.push('FIRST_FLIP');
  if (deckProgress.total > 0 && deckProgress.known === deckProgress.total) codes.push('DECK_DONE');

  const profile = await getProfile(playerId);
  if (profile.level >= 5) codes.push('LEVEL_5');
  if (profile.level >= 10) codes.push('LEVEL_10');
  if (profile.streakDays >= 3) codes.push('STREAK_3');
  if (profile.streakDays >= 7) codes.push('STREAK_7');

  const newBadges = await award(playerId, codes);

  return {
    cardId: card.id,
    status: progress.status as CardStatus,
    flips: progress.flips,
    xpEarned,
    deckProgress,
    // Re-read only when badges changed the profile; otherwise reuse.
    profile: newBadges.length > 0 ? await getProfile(playerId) : profile,
    newBadges,
  };
}
