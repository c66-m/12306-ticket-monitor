/* Small shared presentation helpers. They only build markup; business state
   and RPC behavior remain in the page modules. */
import { esc } from "./dom.js";
import { icon } from "./icons.js";

export function pageHeader(title, subtitle, actions) {
  return '<header class="page-heading"><div class="page-title"><h2>' + esc(title) + '</h2>' +
    (subtitle ? '<p>' + esc(subtitle) + "</p>" : "") + "</div>" +
    (actions ? '<div class="page-actions">' + actions + "</div>" : "") + "</header>";
}

export function iconText(name, label) {
  return icon(name) + "<span>" + esc(label) + "</span>";
}

export function emptyState(iconName, title, text, className) {
  return '<div class="empty-state' + (className ? " " + className : "") + '">' +
    '<div class="empty-icon">' + icon(iconName) + "</div>" +
    '<div class="es-t">' + esc(title) + "</div>" +
    (text ? '<div class="es-s">' + esc(text) + "</div>" : "") + "</div>";
}
