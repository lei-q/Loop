/** Per reading. A missing denominator or counter stays unknown. */
export function postRates(post: { views?: number | null; saves?: number | null; comments?: number | null }) {
  const ratio = (n?: number | null) =>
    post.views != null && post.views > 0 && n != null && n >= 0 ? n / post.views : null;
  return { saveRate: ratio(post.saves), commentRate: ratio(post.comments) };
}
