/* One local, layered symbol set for the whole interface.
   Every glyph lives on a 24px grid and combines a quiet tonal layer,
   a primary contour, and one small highlight—matching the hierarchical
   rendering idea without runtime fetches or icon fonts. */

const PATHS = {
  ticket:
    '<rect class="i-bg" x="2.5" y="5.5" width="19" height="13" rx="4"/>' +
    '<path d="M5 8.2h14v2a2 2 0 0 0 0 4v2H5v-2a2 2 0 0 0 0-4v-2Z"/>' +
    '<path class="i-detail" d="M9.2 9.3v5.4" stroke-dasharray="1.2 2"/>' +
    '<path d="M12.4 10.1h4.3M12.4 14h2.7"/>' +
    '<circle class="i-solid" cx="16.7" cy="14" r=".75"/>',
  train:
    '<rect class="i-bg" x="3.5" y="3" width="17" height="16" rx="5"/>' +
    '<path d="M7.5 5.8h9a2.3 2.3 0 0 1 2.3 2.3v5.4a2.3 2.3 0 0 1-2.3 2.3h-9a2.3 2.3 0 0 1-2.3-2.3V8.1a2.3 2.3 0 0 1 2.3-2.3Z"/>' +
    '<rect class="i-soft" x="7.1" y="8" width="9.8" height="4.1" rx="1.3"/>' +
    '<circle class="i-solid" cx="8.2" cy="14.7" r=".9"/><circle class="i-solid" cx="15.8" cy="14.7" r=".9"/>' +
    '<path d="M8.4 17.9 6 21M15.6 17.9 18 21M8.3 19.2h7.4"/>',
  radar:
    '<circle class="i-bg" cx="12" cy="12" r="9"/>' +
    '<circle class="i-soft" cx="12" cy="12" r="5.3"/>' +
    '<circle cx="12" cy="12" r="8.1"/>' +
    '<path d="m12 12 5.6-4.4"/>' +
    '<circle class="i-solid" cx="12" cy="12" r="1.55"/>' +
    '<path class="i-detail" d="M4.5 12h1.4M18.1 12h1.4M12 4.5v1.4M12 18.1v1.4"/>',
  search:
    '<circle class="i-bg" cx="10.4" cy="10.4" r="7.4"/>' +
    '<circle cx="10.4" cy="10.4" r="5.7"/>' +
    '<circle class="i-soft" cx="9" cy="9" r="2.35"/>' +
    '<path d="m14.6 14.6 4.8 4.8"/>' +
    '<path class="i-detail" d="M7.8 8.1 9.1 6.8"/>',
  plus:
    '<circle class="i-bg" cx="12" cy="12" r="9"/>' +
    '<circle class="i-soft" cx="12" cy="12" r="3.7"/>' +
    '<path d="M12 7.2v9.6M7.2 12h9.6"/>',
  calendar:
    '<rect class="i-bg" x="3.2" y="4.8" width="17.6" height="16.2" rx="4"/>' +
    '<rect class="i-soft" x="5.7" y="9.2" width="12.6" height="9.3" rx="2"/>' +
    '<path d="M5.5 8.8h13v9.5a2.2 2.2 0 0 1-2.2 2.2H7.7a2.2 2.2 0 0 1-2.2-2.2V8.8Z"/>' +
    '<path d="M8 3.3v4M16 3.3v4"/>' +
    '<circle class="i-solid" cx="8.6" cy="12.5" r=".85"/><circle class="i-solid" cx="12" cy="12.5" r=".85"/>' +
    '<path class="i-detail" d="M8.2 15.8h5.6"/>',
  swap:
    '<circle class="i-bg" cx="6.5" cy="7.8" r="4.4"/><circle class="i-bg" cx="17.5" cy="16.2" r="4.4"/>' +
    '<path d="M4 7.8h14.4M15.2 4.6l3.2 3.2-3.2 3.2M20 16.2H5.6M8.8 13l-3.2 3.2L8.8 19.4"/>' +
    '<path class="i-detail" d="M7.2 5.6 5.2 7.8M16.8 14l2 2.2"/>',
  play:
    '<circle class="i-bg" cx="12" cy="12" r="9.2"/>' +
    '<path class="i-soft" d="M9.2 7.2 18 12l-8.8 4.8Z"/>' +
    '<path d="M9.3 7.4 17.8 12l-8.5 4.6Z"/>' +
    '<path class="i-detail" d="M10.8 9.2v5.6"/>',
  pause:
    '<circle class="i-bg" cx="12" cy="12" r="9.2"/>' +
    '<rect class="i-med" x="7.6" y="6.8" width="3.1" height="10.4" rx="1.35"/>' +
    '<rect class="i-med" x="13.3" y="6.8" width="3.1" height="10.4" rx="1.35"/>' +
    '<path d="M8.1 7.1v9.8M15.9 7.1v9.8"/>',
  stop:
    '<circle class="i-bg" cx="12" cy="12" r="9.2"/>' +
    '<rect class="i-med" x="7.3" y="7.3" width="9.4" height="9.4" rx="2.4"/>' +
    '<rect x="7.3" y="7.3" width="9.4" height="9.4" rx="2.4"/>' +
    '<path class="i-detail" d="M9.6 9.1h4.8"/>',
  edit:
    '<path class="i-bg" d="M4 19.2 8.5 18 19.2 7.3l-2.8-2.8L5.7 15.2 4 19.2Z"/>' +
    '<path d="m5.2 16 11.2-11.2 2.8 2.8L8 18.8l-4 .7.9-3.5Z"/>' +
    '<path class="i-detail" d="m14.9 6.3 2.8 2.8M8 18.8l2.4-2.3M12.5 20.2h7.8"/>',
  trash:
    '<path class="i-bg" d="M6.7 7.5h10.6l-.8 12.1a1.6 1.6 0 0 1-1.6 1.4H9.1a1.6 1.6 0 0 1-1.6-1.4L6.7 7.5Z"/>' +
    '<path d="M4.4 7.2h15.2M8.8 7.2V4.5h6.4v2.7M7 7.2l.8 12.7h8.4L17 7.2"/>' +
    '<path class="i-detail" d="M10 10.8v5.6M14 10.8v5.6"/>',
  document:
    '<path class="i-bg" d="M6 3.2h7.9l4.6 4.6v11.3a1.7 1.7 0 0 1-1.7 1.7H6a1.7 1.7 0 0 1-1.7-1.7V4.9A1.7 1.7 0 0 1 6 3.2Z"/>' +
    '<path class="i-soft" d="M14.2 3.6v4.5h4.4"/>' +
    '<path d="M6 3.5h8l4 4v13H6v-17ZM14 3.5v4h4M9 12h6M9 16h4"/>' +
    '<circle class="i-solid" cx="15.1" cy="16.1" r="1.25"/>',
  bookmark:
    '<path class="i-bg" d="M6 4.2h12v16.3l-6-3.8-6 3.8V4.2Z"/>' +
    '<path d="M7 4.2h10v15.7l-5-3.1-5 3.1V4.2Z"/>' +
    '<path class="i-detail" d="M9.3 7.3h5.4M9.3 10.2h3.4"/>',
  refresh:
    '<circle class="i-bg" cx="12" cy="12" r="8.9"/>' +
    '<path d="M19.1 8.1a8.1 8.1 0 1 0 .8 7.2"/>' +
    '<path d="M19.2 3.6v4.7h-4.7"/>' +
    '<path class="i-detail" d="M9.1 12.1a2.9 2.9 0 0 1 5-2"/>',
  check:
    '<circle class="i-bg" cx="12" cy="12" r="9"/>' +
    '<circle class="i-soft" cx="12" cy="12" r="5.3"/>' +
    '<path d="m7.5 12.2 3 3 6.1-6.4"/>',
  close:
    '<path d="M7 7 17 17M17 7 7 17"/>',
  alert:
    '<path class="i-bg" d="M12 3.3 21 20H3L12 3.3Z"/>' +
    '<path class="i-soft" d="M12 7.1 17.9 18H6.1L12 7.1Z"/>' +
    '<path d="M12 3.7 20.8 19.7H3.2L12 3.7Z"/>' +
    '<path d="M12 9.1v4.7"/>' +
    '<circle class="i-solid" cx="12" cy="17" r="1.05"/>',
  lock:
    '<rect class="i-bg" x="4.6" y="9.5" width="14.8" height="11.2" rx="3.2"/>' +
    '<rect class="i-soft" x="7.2" y="12" width="9.6" height="6.2" rx="1.6"/>' +
    '<rect x="5.6" y="10.2" width="12.8" height="9.5" rx="2.6"/>' +
    '<path d="M8.4 10.2V7.6a3.6 3.6 0 0 1 7.2 0v2.6"/>' +
    '<circle class="i-solid" cx="12" cy="14.4" r="1.15"/><path d="M12 15.2v2"/>',
  user:
    '<circle class="i-bg" cx="12" cy="12" r="9.2"/>' +
    '<circle class="i-soft" cx="12" cy="8.1" r="3.15"/>' +
    '<path class="i-bg" d="M5.7 19.8c.5-3.7 2.8-5.7 6.3-5.7s5.8 2 6.3 5.7"/>' +
    '<circle cx="12" cy="8.1" r="3.05"/><path d="M6 19.7c.5-3.4 2.6-5.3 6-5.3s5.5 1.9 6 5.3"/>',
  users:
    '<circle class="i-bg" cx="12" cy="12" r="9.2"/>' +
    '<circle class="i-soft" cx="9" cy="8.2" r="2.8"/><circle class="i-soft" cx="17.2" cy="9.2" r="2.05"/>' +
    '<circle cx="9" cy="8.2" r="2.75"/><path d="M3.3 18.7c.5-3.1 2.3-4.9 5.7-4.9s5.2 1.8 5.7 4.9"/>' +
    '<path d="M15.1 14.5c2.9.1 4.6 1.7 5.1 4.3"/>',
  eye:
    '<path class="i-bg" d="M2.5 12s3.4-5.8 9.5-5.8S21.5 12 21.5 12s-3.4 5.8-9.5 5.8S2.5 12 2.5 12Z"/>' +
    '<path d="M3.3 12s3.2-5.2 8.7-5.2 8.7 5.2 8.7 5.2-3.2 5.2-8.7 5.2S3.3 12 3.3 12Z"/>' +
    '<circle class="i-soft" cx="12" cy="12" r="3.25"/>' +
    '<circle cx="12" cy="12" r="2.45"/><circle class="i-solid" cx="11.2" cy="11.2" r=".8"/>',
  receipt:
    '<path class="i-bg" d="M6 3.4h12V20l-2-1.2-2 1.2-2-1.2-2 1.2-2-1.2L6 20V3.4Z"/>' +
    '<path class="i-soft" d="M8.1 6.2h7.8v4.1H8.1Z"/>' +
    '<path d="M6.6 3.8h10.8v16.3l-2.1-1.2-2.1 1.2-2.1-1.2-2.1 1.2-2.4-1.3V3.8Z"/>' +
    '<path d="M9 12.1h6M9 15.4h4"/>' +
    '<path class="i-detail" d="M10 7.3h4"/>',
  pin:
    '<path d="M8.2 4.2h7.6M9.1 5.8h5.8l-.7 4.2 2.6 3H7.2l2.6-3-.7-4.2ZM12 13v7.2"/>' +
    '<path class="i-detail" d="M9.5 16.6h5"/>',
  mini:
    '<rect x="3.8" y="5" width="16.4" height="14" rx="3"/>' +
    '<rect x="12" y="10.7" width="6.8" height="6.8" rx="1.6"/>' +
    '<path class="i-detail" d="M6.8 8.1h4.2M6.8 11h2.1"/>' +
    '<circle class="i-solid" cx="15.4" cy="13.3" r=".72"/>',
  minimize:
    '<path d="M6.5 12h11"/>',
  maximize:
    '<rect x="6.5" y="6.5" width="11" height="11" rx="1.8"/>',
  back:
    '<path d="m12.8 5.8-6.2 6.2 6.2 6.2M6.8 12h10.4"/>' +
    '<path class="i-detail" d="M7.2 9.8 4.8 12l2.4 2.2"/>',
  chevronDown:
    '<path class="i-halo" d="m6.2 9.2 5.8 5.8 5.8-5.8"/>' +
    '<path d="m6.6 9.6 5.4 5.4 5.4-5.4"/>',
  chevronRight:
    '<path class="i-halo" d="m9.2 6.2 5.8 5.8-5.8 5.8"/>' +
    '<path d="m9.6 6.6 5.4 5.4-5.4 5.4"/>',
  settings:
    '<circle class="i-bg" cx="12" cy="12" r="9"/>' +
    '<circle class="i-soft" cx="12" cy="12" r="4.8"/>' +
    '<circle cx="12" cy="12" r="2.8"/>' +
    '<path d="M12 3v2.3M12 18.7V21M3 12h2.3M18.7 12H21M5.6 5.6l1.7 1.7M16.7 16.7l1.7 1.7M18.4 5.6l-1.7 1.7M7.3 16.7l-1.7 1.7"/>',
  history:
    '<circle class="i-bg" cx="12" cy="12" r="9"/>' +
    '<path class="i-soft" d="M12 6.6v5.7l3.6 2.1-3.6 2.1Z"/>' +
    '<path d="M4.6 7.6V3.9M4.6 3.9h3.7M4.9 7.2A8.2 8.2 0 1 1 4.1 14"/>' +
    '<path d="M12 7.5V12l3 2"/>',
  list:
    '<rect class="i-bg" x="3" y="4" width="18" height="16" rx="4"/>' +
    '<circle class="i-solid" cx="6.5" cy="8" r="1"/><circle class="i-solid" cx="6.5" cy="12" r="1"/><circle class="i-solid" cx="6.5" cy="16" r="1"/>' +
    '<path d="M9.2 8h8.6M9.2 12h8.6M9.2 16h6"/>' +
    '<path class="i-detail" d="M9.2 5.8h5.6"/>',
  shield:
    '<path class="i-bg" d="M12 2.8 19.8 6v5.4c0 4.6-2.7 8-7.8 10.3-5.1-2.3-7.8-5.7-7.8-10.3V6L12 2.8Z"/>' +
    '<path class="i-soft" d="M12 5.6 17.4 8v3.4c0 3.3-1.8 5.8-5.4 7.6-3.6-1.8-5.4-4.3-5.4-7.6V8L12 5.6Z"/>' +
    '<path d="M12 3.2 19 6v5.2c0 4.3-2.5 7.4-7 9.6-4.5-2.2-7-5.3-7-9.6V6l7-2.8Z"/>' +
    '<path d="m8.5 12.1 2.2 2.2 4.7-5"/>',
  link:
    '<circle class="i-bg" cx="8.2" cy="15.8" r="5"/><circle class="i-bg" cx="15.8" cy="8.2" r="5"/>' +
    '<path d="m9.5 14.5 5-5M7.8 16.1l-1 1a3.5 3.5 0 0 1-5-5l3.1-3.1a3.5 3.5 0 0 1 5 0M16.2 7.9l1-1a3.5 3.5 0 0 1 5 5l-3.1 3.1a3.5 3.5 0 0 1-5 0"/>',
  ellipsis:
    '<rect class="i-bg" x="2.7" y="6.2" width="18.6" height="11.6" rx="5.8"/>' +
    '<path class="i-detail" d="M6.6 8.8h10.8"/>' +
    '<circle class="i-solid" cx="7.4" cy="12" r="1.25"/>' +
    '<circle class="i-solid" cx="12" cy="12" r="1.25"/>' +
    '<circle class="i-solid" cx="16.6" cy="12" r="1.25"/>' +
    '<path d="M5.1 12h1.3M10.8 12h2.4M16.2 12h2.7"/>',
  returnKey:
    '<rect class="i-bg" x="2.8" y="5" width="18.4" height="14" rx="4.2"/>' +
    '<path class="i-soft" d="M6.1 9.1h7.7v7.2h3.1V9.1"/>' +
    '<path d="M17.4 8.1v8.6h-3.2v-7H6.4"/>' +
    '<path class="i-detail" d="m7.9 7.5-2.6 2.6L7.9 12.7"/>',
};

export function icon(name, className) {
  const body = PATHS[name] || PATHS.ticket;
  return '<svg class="ui-icon' + (className ? " " + className : "") +
    '" viewBox="0 0 24 24" aria-hidden="true" focusable="false">' + body + "</svg>";
}

// Static HTML carries only a named placeholder; the renderer fills it with the
// same layered geometry as icons produced by icon(), so both paths never drift.
export function hydrateIcons(root) {
  if (!root || !root.querySelectorAll) return;
  root.querySelectorAll("svg[data-icon]").forEach((svg) => {
    svg.innerHTML = PATHS[svg.dataset.icon] || PATHS.ticket;
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
  });
}
