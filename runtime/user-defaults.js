// WaveDash Browser fast-dev & clean default preferences

// Fast dev & chrome debugging
user_pref("browser.dom.window.dump.enabled", true);
user_pref("devtools.chrome.enabled", true);
user_pref("devtools.debugger.remote-enabled", true);
user_pref("devtools.debugger.prompt-connection", false);
user_pref("nglayout.debug.disable_xul_cache", true);
user_pref("nglayout.debug.disable_xul_fastload", true);
user_pref("toolkit.legacyUserProfileCustomizations.stylesheets", true);

// Clean WaveDash browsing UX
user_pref("browser.shell.checkDefaultBrowser", false);
user_pref("browser.aboutwelcome.enabled", false);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("browser.tabs.warnOnClose", false);
user_pref("browser.tabs.inTitlebar", 1);
user_pref("browser.toolbars.bookmarks.visibility", "never");
user_pref("browser.uidensity", 1);
user_pref("extensions.pocket.enabled", false);
user_pref("trailhead.firstrun.didSeeAboutWelcome", true);
user_pref("datareporting.policy.firstRunURL", "");

// Start with a useful visual workspace page
user_pref("browser.startup.page", 1);
user_pref("browser.startup.homepage", "https://news.ycombinator.com/|https://developer.mozilla.org/en-US/|https://github.com/ckissane/wavedash-browser");
