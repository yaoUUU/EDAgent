export function createCredentialFilter(key: string) {
  let pending = "";
  return (chunk: string, final: boolean) => {
    // Retain only a possible key prefix until the next delta resolves it.
    const text = (pending + chunk).replaceAll(key, "[已隐藏]");
    let keep = final ? 0 : Math.min(key.length - 1, text.length);
    while (keep > 0 && !text.endsWith(key.slice(0, keep))) keep--;
    const split = text.length - keep;
    pending = text.slice(split);
    return text.slice(0, split);
  };
}
