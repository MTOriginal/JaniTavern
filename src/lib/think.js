export function splitThinkContent(raw) {
  let text = String(raw ?? '');
  const thoughts = [];
  text = text.replace(/<think\b[^>]*>([\s\S]*?)<\/think>/gi, (_match, inner) => {
    const thought = inner.trim();
    if (thought) thoughts.push(thought);
    return '';
  });
  text = text.replace(/<think\b[^>]*>([\s\S]*)$/gi, (_match, inner) => {
    const thought = inner.trim();
    if (thought) thoughts.push(thought);
    return '';
  });
  text = text.replace(/<\/?think\b[^>]*>/gi, '');
  return { content: text.trim(), thinking: thoughts.join('\n\n') };
}
