// What the one-time setup of an AppImage installs and says (setup-sandbox.ts shows it).

export const PROFILE_PATH = '/etc/apparmor.d/vajra-desktop-appimage'
/** Named by its launcher, because every start mounts the AppImage in a new folder. */
export const PROFILE = `abi <abi/4.0>,
include <tunables/global>

profile vajra-desktop-appimage /tmp/.mount_*/AppRun flags=(unconfined) {
  userns,
}
`
/**
 * Run by root with the profile as its argument, so root reads no file another program could change. It is
 * loaded from a new file, which takes the place of an earlier one only then. AppArmor skips names with a dot.
 */
export const INSTALL = `set -e
umask 022
new=$(mktemp /etc/apparmor.d/.vajra-XXXXXXXX)
trap 'rm -f "$new"' EXIT
printf '%s' "$1" > "$new"
chmod 644 "$new"
apparmor_parser -r "$new"
mv -f "$new" ${PROFILE_PATH}`

const quoted = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`
/** The same for a terminal, so that it keeps an earlier profile too when it fails. */
export const BY_HAND = `sudo /bin/sh -c ${quoted(INSTALL)} sh ${quoted(PROFILE)}
`

export type Need = 'profile' | 'installed' | 'namespaces-off'

/** What stands in the way, from the same settings the launcher read. */
export function needed(read: (path: string) => string | null): Need {
  const off = (path: string): boolean => read(path)?.trim() === '0'
  if (off('/proc/sys/kernel/unprivileged_userns_clone') || off('/proc/sys/user/max_user_namespaces')) return 'namespaces-off'
  return read(PROFILE_PATH) === PROFILE ? 'installed' : 'profile'
}

export const TEXT: Record<Need, { message: string; detail: string }> = {
  profile: {
    message: 'Vajra needs one permission before it can start',
    detail: `This system lets only listed programs sandbox their windows, and an AppImage cannot list itself. Vajra will not run without that sandbox.

Allow adds this AppArmor profile as ${PROFILE_PATH}. You are asked for your password once:

${PROFILE}
It lets Vajra make user namespaces. Another program that you run could use it too, by imitating the path in it. Sessions confined by Vajra cannot.

To take it back: sudo apparmor_parser -R ${PROFILE_PATH} && sudo rm ${PROFILE_PATH}`,
  },
  installed: {
    message: 'Vajra has its permission, but it did not take effect',
    detail: `The profile ${PROFILE_PATH} is there, but this start does not run under it. That happens when AppArmor has not loaded it yet, or when TMPDIR makes AppImages open somewhere other than /tmp.

Allow loads it again. If this message comes back, start Vajra without TMPDIR set.`,
  },
  'namespaces-off': {
    message: 'This system has user namespaces turned off',
    detail: 'Vajra needs them, both for its window and to confine agents. Run "vajra doctor" in a terminal: it names the setting and what to do.',
  },
}
