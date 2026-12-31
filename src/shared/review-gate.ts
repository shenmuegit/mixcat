import type { HumanReviewView } from './types.js';
import { itemMaterialMatches, type ManagementState } from './project-items.js';

export type ReviewGateState = { humanReviews: readonly HumanReviewView[]; management?: ManagementState };

export function reviewGroupKey(review: Pick<HumanReviewView, 'id' | 'sessionId' | 'reviewKey'>): string {
  return review.reviewKey ? `${review.sessionId}:key:${review.reviewKey}` : `${review.sessionId}:id:${review.id}`;
}

export function resolveLatestReview(reviews: readonly HumanReviewView[], reviewId: string): HumanReviewView | undefined {
  const seen = new Set<string>();
  let currentId = reviewId;
  while (!seen.has(currentId)) {
    seen.add(currentId);
    const review = reviews.find(item => item.id === currentId);
    if (!review) return undefined;
    if (review.status === 'superseded' && review.supersededBy) {
      currentId = review.supersededBy;
      continue;
    }
    return review;
  }
  return undefined;
}

export function reviewMaterialsCurrent(review: Pick<HumanReviewView, 'itemMaterials' | 'materialsCurrent'>, management?: ManagementState): boolean {
  if (!review.itemMaterials?.length) return true;
  if (management) {
    return review.itemMaterials.every(material => itemMaterialMatches(management.items.find(entry => entry.id === material.id), material));
  }
  return review.materialsCurrent === true;
}

export function pendingReviewsForSession(reviews: readonly HumanReviewView[], sessionId?: string): HumanReviewView[] {
  const latest = new Map<string, HumanReviewView>();
  for (const review of reviews) {
    if (sessionId && review.sessionId !== sessionId) continue;
    const key = reviewGroupKey(review);
    const current = latest.get(key);
    if (!current || review.version > current.version) latest.set(key, review);
  }
  return [...latest.values()].filter(review => review.status === 'pending' && !review.supersededBy);
}

export function reviewGate(
  state: ReviewGateState,
  target: { sessionId: string; blockedByReviewIds?: readonly string[] },
): { state: 'ready' | 'waiting' | 'stale'; reviewIds: string[] } {
  const waiting = new Set<string>(), stale = new Set<string>();
  for (const pending of pendingReviewsForSession(state.humanReviews, target.sessionId)) {
    waiting.add(pending.id);
  }
  for (const reviewId of target.blockedByReviewIds ?? []) {
    const resolved = resolveLatestReview(state.humanReviews, reviewId);
    if (!resolved) {
      stale.add(reviewId);
      continue;
    }
    if (!reviewMaterialsCurrent(resolved, state.management)) {
      stale.add(resolved.id);
      continue;
    }
    const decision = resolved.decision;
    const resolvedDecision = (resolved.status === 'approved' || resolved.status === 'changes_requested')
      && !!decision && decision.reviewId === resolved.id && decision.version === resolved.version && decision.bundleHash === resolved.bundleHash;
    if (!resolvedDecision) waiting.add(resolved.id);
  }
  return { state: stale.size ? 'stale' : waiting.size ? 'waiting' : 'ready', reviewIds: [...new Set([...stale, ...waiting])] };
}
