/**
 * MailSweep — i18n helper (background modules + options page)
 * ---------------------------------------------
 * One getMessage() for every module context that can import ES modules.
 *
 * @param {string} key - locale key from _locales/<lang>/messages.json
 * @param {string|string[]} [substitutions]
 * @returns {string} the translated string, or the key itself when missing
 *   (a missing key must be VISIBLE, not rendered as "undefined")
 */
export function getMessage(key, substitutions = []) {
  return browser.i18n.getMessage(key, substitutions) || key;
}
