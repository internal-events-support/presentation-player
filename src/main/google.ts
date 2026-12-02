// The optional Google sign-in, used to open decks shared with a person rather than "anyone with the link". The user
// signs in to Google in a window that uses the app's own browser profile (an Electron session). The live player runs
// in the same profile, so it sees the deck too, and the app's own downloads go through it with its cookies. Nothing
// is stored by the app itself: the session lives in the profile, whose cookies Chromium encrypts with the system's
// keychain where it has one.
import { BrowserWindow, session, shell, type Session } from 'electron';
import crypto from 'node:crypto';

const SERVICE_URL = 'https://docs.google.com/presentation/';
const SIGN_IN_URL = `https://accounts.google.com/ServiceLogin?service=wise&passive=1209600&continue=${SERVICE_URL}u/0/`;
// Google's session cookies; they're only there while an account is signed in.
const SESSION_COOKIES = new Set(['SID', '__Secure-1PSID', '__Secure-3PSID']);
const DEAD_COOKIES = new Set([
  ...SESSION_COOKIES, 'HSID', 'SSID', 'APISID', 'SAPISID', '__Secure-1PAPISID', '__Secure-3PAPISID',
  'SIDCC', '__Secure-1PSIDCC', '__Secure-3PSIDCC', '__Secure-1PSIDTS', '__Secure-3PSIDTS', 'OSID', '__Secure-OSID',
  'LSID', '__Host-1PLSID', '__Host-3PLSID',
]);

const isGoogleDomain = (domain: string) => {
  const d = domain.replace(/^\./, '').toLowerCase();
  return d === 'google.com' || d.endsWith('.google.com') || d.endsWith('.googleusercontent.com');
};

/**
 * Google's "You need access" page defaults the requested role to Editor; the app only needs to view, so pick Viewer
 * once the page has drawn it. Best effort: the user can still change it.
 */
const PICK_VIEWER = `(() => {
  let tries = 0;
  const pick = () => {
    const radios = [...document.querySelectorAll('input[type=radio], [role=radio]')];
    if (radios.length >= 2) {
      const viewer = radios.find(r => /viewer/i.test((r.closest('label') || r.parentElement || r).textContent || r.getAttribute('aria-label') || '')) || radios[0];
      viewer.click();
    } else if (++tries < 40) setTimeout(pick, 250);
  };
  pick();
})();`;

export interface GoogleHooks {
  email: () => string;
  setEmail: (email: string) => void;
  clearPictures: () => void;
  icon: string;
  parent: () => BrowserWindow | null;
}

export class GoogleAccount {
  private signedInValue = false;
  private expiredValue = false;
  private emailValue: string | null = null;
  private check: Promise<void> | null = null;
  private signIn: { win: BrowserWindow; result: Promise<string | null> } | null = null;
  private page: BrowserWindow | null = null;
  private listeners: (() => void)[] = [];
  readonly session: Session;

  /** Each settings file gets its own profile, so a second copy of the app (--settings) can use another account. */
  constructor(settingsFile: string, defaultSettingsFile: string, userAgent: string, private hooks: GoogleHooks) {
    const name = settingsFile === defaultSettingsFile ? 'google'
      : 'google-' + crypto.createHash('sha256').update(settingsFile.toLowerCase()).digest('hex').slice(0, 12);
    this.session = session.fromPartition(`persist:${name}`);
    // Google turns away sign-ins from browsers that look embedded.
    this.session.setUserAgent(userAgent);
  }

  get signedIn(): boolean { return this.signedInValue; }
  /** Google has ended the session (they last a limited time), so the account has to sign in again. */
  get expired(): boolean { return this.expiredValue; }
  /** The address of the account that's signed in, or was until Google signed it out. */
  get email(): string | null { return this.emailValue; }

  onChanged(f: () => void): void { this.listeners.push(f); }

  /** Reads the saved session (if any), then checks it every ten minutes. */
  async initialize(): Promise<void> {
    // Normally well under a second; don't hold up opening the last deck if Google is slow.
    await Promise.race([this.refresh(), new Promise((r) => setTimeout(r, 5000))]);
    setInterval(() => void this.refresh(), 10 * 60e3).unref();
  }

  /** Checks whether Google still accepts the session. */
  checkNow(): Promise<void> { return this.refresh(); }

  /** Opens the sign-in window (or brings it forward). Resolves to an error message, or null once signed in. */
  async signInWindow(): Promise<string | null> {
    if (this.signIn) {
      this.signIn.win.focus();
      return this.signIn.result;
    }
    // One account at a time: start from a clean slate so Google doesn't pick another one.
    await this.clearSession();
    const win = this.window(SIGN_IN_URL, 'Sign in to Google – Presentation Player', 520, 720);
    const result = new Promise<string | null>((resolve) => {
      win.webContents.on('page-title-updated', (_e, t) => { if (t) win.setTitle(t); });
      // Google sends you on to Slides once you're in; that's the cue to close.
      win.webContents.on('did-navigate', (_e, url) => {
        if (url.toLowerCase().startsWith(SERVICE_URL)) { resolve(null); win.close(); }
      });
      win.on('closed', () => resolve(null));
    });
    this.signIn = { win, result };
    try {
      const error = await result;
      await this.refresh();
      return error ?? (this.signedInValue ? null : 'The sign-in window was closed before you finished signing in.');
    } finally {
      this.signIn = null;
    }
  }

  /**
   * Opens Google's page for a presentation or Drive file in a window on the signed-in account, so the user can press
   * Google's own "Request access" there (the request then comes from the account the app uses).
   */
  showRequestAccess(url: string): string | null {
    try {
      if (this.page && !this.page.isDestroyed()) {
        void this.page.loadURL(url);
        this.page.focus();
        return null;
      }
      const page = this.window(url, 'Request access – Presentation Player', 960, 720);
      page.webContents.on('did-finish-load', () => void page.webContents.executeJavaScript(PICK_VIEWER).catch(() => undefined));
      // Signing in on that page counts too.
      page.on('closed', () => { this.page = null; void this.refresh(); });
      this.page = page;
      return null;
    } catch (e) {
      this.page = null;
      return `Couldn't open Google's page: ${(e as Error).message}`;
    }
  }

  private window(url: string, title: string, width: number, height: number): BrowserWindow {
    const parent = this.hooks.parent();
    const win = new BrowserWindow({
      width, height, minWidth: 420, minHeight: 560, title, icon: this.hooks.icon, parent: parent ?? undefined, autoHideMenuBar: true,
      backgroundColor: '#ffffff', webPreferences: { session: this.session, contextIsolation: true, sandbox: true },
    });
    win.removeMenu();
    // Help and privacy links open in the default browser rather than in a popup.
    win.webContents.setWindowOpenHandler(({ url: u }) => {
      if (/^https:\/\//i.test(u)) void shell.openExternal(u);
      return { action: 'deny' };
    });
    win.on('page-title-updated', (e) => e.preventDefault());
    void win.loadURL(url);
    return win;
  }

  async signOut(): Promise<void> {
    this.hooks.setEmail('');
    this.hooks.clearPictures();
    await this.clearSession();
    await this.refresh();
  }

  private async clearSession(): Promise<void> {
    await this.session.clearStorageData({ storages: ['cookies', 'localstorage', 'indexdb', 'cachestorage', 'serviceworkers'] });
    await this.session.clearCache();
  }

  /** The Google cookies of the session, as a Cookie header for an address. */
  private async cookies(): Promise<Electron.Cookie[]> {
    return (await this.session.cookies.get({})).filter((c) => isGoogleDomain(c.domain ?? ''));
  }

  private refresh(): Promise<void> {
    // One check at a time; whoever asks meanwhile waits for the same one.
    if (!this.check) this.check = this.refreshNow().finally(() => { this.check = null; });
    return this.check;
  }

  private async refreshNow(): Promise<void> {
    const before = JSON.stringify([this.signedInValue, this.expiredValue, this.emailValue]);
    const saved = this.hooks.email();
    const cookies = await this.cookies();
    if (!cookies.some((c) => SESSION_COOKIES.has(c.name))) {
      this.signedInValue = false;
      this.expiredValue = saved.length > 0; // it was signed in, and nobody signed it out here
      this.emailValue = this.expiredValue ? saved : null;
    } else if (await this.accepted() !== false) {
      // No answer (offline, say): assume it's still good.
      this.signedInValue = true;
      this.expiredValue = false;
      this.emailValue = (await this.fetchEmail()) ?? (saved || null);
      if (this.emailValue && saved !== this.emailValue) this.hooks.setEmail(this.emailValue);
    } else {
      // The cookies are still here but Google no longer accepts them. Dropped: with a dead session Google refuses
      // even public videos.
      this.emailValue = saved || (await this.fetchEmail());
      this.hooks.setEmail(this.emailValue ?? 'a Google account');
      for (const c of await this.cookies()) {
        if (!DEAD_COOKIES.has(c.name)) continue;
        const host = (c.domain ?? '').replace(/^\./, '');
        await this.session.cookies.remove(`https://${host}${c.path ?? '/'}`, c.name).catch(() => undefined);
      }
      this.signedInValue = false;
      this.expiredValue = true;
    }
    if (before !== JSON.stringify([this.signedInValue, this.expiredValue, this.emailValue])) for (const f of this.listeners) f();
  }

  /** Google sends Slides' home page to the sign-in page once the session has ended. Null when there's no telling. */
  private async accepted(): Promise<boolean | null> {
    try {
      const r = await this.session.fetch(`${SERVICE_URL}u/0/`, { credentials: 'include', signal: AbortSignal.timeout(20e3) });
      const host = new URL(r.url).host;
      return host === 'accounts.google.com' ? false : host === 'docs.google.com' ? true : null;
    } catch {
      return null;
    }
  }

  /** Asks Google which account the cookies belong to (the same request Chrome uses). */
  private async fetchEmail(): Promise<string | null> {
    try {
      const r = await this.session.fetch('https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard', {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '', signal: AbortSignal.timeout(15e3),
      });
      if (!r.ok) return null;
      return /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.exec(await r.text())?.[0] ?? null;
    } catch {
      return null;
    }
  }
}
