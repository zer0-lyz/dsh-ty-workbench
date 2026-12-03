// Resolve saved OpenCLI browser routing options for workbench browser consumers.
// Diagnostics enumerate available contexts separately; selected profile routes business commands.
export async function browserOptionsFromStore(store, extra) {
  const config = await store.config();
  if (config.browserProfileError) {
    const error = new Error(config.browserProfileError);
    error.code = 'BROWSER_PROFILE_CONFIG_UNREADABLE';
    throw error;
  }
  return { profile: config.browserProfile, ...(extra || {}) };
}
