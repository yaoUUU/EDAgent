globalThis.fetch = async () => {
  throw new Error("Network requests are disabled in offline tests.");
};
