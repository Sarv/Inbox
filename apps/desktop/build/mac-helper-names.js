// Brands the macOS helper apps' CFBundleName.
//
// electron-builder renames each helper's file, executable, display name and
// bundle id ("Sarv Inbox Helper (GPU).app", com.sarv.sarvinbox.helper.GPU) but
// leaves CFBundleName as Electron shipped it: "Electron Helper", "Electron
// Helper (GPU)" and so on. macOS names a process by that key in some of its own
// prompts. The network service runs in "Sarv Inbox Helper", so 1.5.0 asked
// users to "Allow "Electron" to find devices on local networks?".
//
// Each helper's CFBundleName is set to its bundle's own name. Runs from
// afterPack, which comes before signing, so the signature covers the new
// value. Uses electron-builder's own plist reader and writer, the same one
// that wrote these files a moment earlier. Idempotent: the universal build
// runs it on each slice and again on the merged app, and the slices must stay
// identical for the merge.

const { readdir } = require('node:fs/promises')
const { join } = require('node:path')

const HELPER_SUFFIX = '.app'

/**
 * Set CFBundleName on every "<product> Helper….app" in `frameworksDir`.
 * Throws when none is found (a release must never ship with the step silently
 * skipped) and when a helper still says "Electron" afterwards.
 *
 * @param {{ frameworksDir: string, productFilename: string,
 *   plist?: { parsePlistFile(file: string): Promise<Record<string, unknown>>,
 *             savePlistFile(file: string, data: unknown): Promise<void> } }} options
 * @returns {Promise<string[]>} the names now set, sorted
 */
async function brandMacHelperNames({ frameworksDir, productFilename, plist = require('app-builder-lib/out/util/plist.js') }) {
  const prefix = `${productFilename} Helper`
  const entries = await readdir(frameworksDir, { withFileTypes: true })
  const helpers = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix) && entry.name.endsWith(HELPER_SUFFIX))
    .map((entry) => entry.name.slice(0, -HELPER_SUFFIX.length))
    .sort()
  if (helpers.length === 0) {
    throw new Error(`mac-helper-names: no "${prefix}*.app" in ${frameworksDir}`)
  }
  const names = []
  for (const name of helpers) {
    const file = join(frameworksDir, `${name}${HELPER_SUFFIX}`, 'Contents', 'Info.plist')
    const info = await plist.parsePlistFile(file)
    if (info.CFBundleName !== name) {
      await plist.savePlistFile(file, { ...info, CFBundleName: name })
    }
    names.push(name)
  }
  for (const name of names) {
    if (/electron/i.test(name)) throw new Error(`mac-helper-names: helper still named "${name}"`)
  }
  return names
}

module.exports = { brandMacHelperNames }
