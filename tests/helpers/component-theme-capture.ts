// Shared by the two isolated desktop component fixtures. Settle the product's
// theme transitions before each frame without adding extra test processes.
export const componentThemes = String.raw`
async function capturePair(name, scrollTo) {
  await capture(name, scrollTo);
  if (!${Boolean(process.env.CONSOLE_VISUAL_ARTIFACTS)}) return;
  const settle = async theme => {
    document.documentElement.dataset.theme = theme;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished));
  };
  await settle("light");
  await capture(name + "-light", scrollTo);
  await settle("dark");
}
`;
