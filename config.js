/**
 * PDF Header Stamper – configuration
 * Edit this file to change defaults, header styles, and UI labels.
 * All values can be overridden at runtime by the user interface.
 */
window.APP_CONFIG = {
  // App title shown in the header
  title: "PDF Header Stamper",

  // Default placement
  defaultPosition: "top", // "top" | "bottom"
  defaultOverlap: true, // true = header drawn on top of the page (page grows only if the header hangs past an edge); false = page is extended by the header band, content untouched
  defaultMaxHeight: 90, // cap for the header's initial / "Fit width" height (points). The page grows to fit the header, so this never clips it.
  defaultMarginX: 36, // horizontal margin when using Fit Width
  defaultOffsetY: 0, // vertical offset from top/bottom edge (points)
  defaultOpacity: 1.0,

  // Background color painted behind the header (the added band / strip). Can be changed with the eyedropper.
  defaultBackground: "#ffffff",
  // Overlap mode only: also paint the background color as a full-width strip behind the header
  defaultFillBehind: true,
  // Non-overlap mode: padding (points) above and below the header inside the added band
  bandPadding: 6,

  // Paper size fitting (aspect-locked, never crop)
  // F4 portrait ≈ 210 × 330 mm. Points: 1 mm = 72/25.4 ≈ 2.8346 pt
  paperSizes: {
    F4: { width: 595.28, height: 935.43 }, // 210 × 330 mm
    A4: { width: 595.28, height: 841.89 }, // 210 × 297 mm
    Letter: { width: 612, height: 792 }, // 8.5 × 11 in
  },
  defaultPaper: "A4",
  // true = scale content to fit inside selected paper (prefer height, fall back to width if needed)
  fitToPaper: true,

  // Sign & Stamp (free-drag marks)
  // Coordinates are in points relative to the output page (bottom-left origin).
  // x,y = bottom-left of the mark; w = width (height follows aspect).
  sign: {
    enabled: true,
    global: true, // true = one position for all pages; false = per-page
    imageUrl: "assets/L2.png",
    defaultW: 120, // points
    defaultX: 440, // near right on F4 (~595 wide)
    defaultY: 40, // near bottom
  },
  stamp: {
    enabled: true,
    global: true,
    imageUrl: "assets/ACSA.png",
    defaultW: 160,
    defaultX: 40, // near left
    defaultY: 40, // near bottom
  },

  // Page targeting defaults
  defaultPagesMode: "all", // "all" | "first" | "last" | "specific"
  defaultSpecificPages: "", // e.g. "1,4,5,8" (1-based)

  // Predefined header styles (appear in the dropdown)
  // imageUrl can be a data URL, absolute https URL, or null (means "upload your own")
  headerStyles: [
    {
      id: "custom",
      name: "Custom upload…",
      imageUrl: null,
    },
    {
      id: "h1",
      name: "ACT Global Header",
      imageUrl: "assets/H1.png",
    },
    {
      id: "sample-banner",
      name: "Sample Banner (blue)",
      // Tiny placeholder – replace with your own base64 or URL
      imageUrl:
        "data:image/svg+xml;base64," +
        btoa(
          `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="120" viewBox="0 0 800 120">
          <rect width="800" height="120" fill="#1e40af"/>
          <text x="40" y="70" font-family="Arial, sans-serif" font-size="36" fill="white" font-weight="bold">COMPANY HEADER</text>
          <text x="40" y="100" font-family="Arial, sans-serif" font-size="16" fill="#bfdbfe">Confidential · Page stamp</text>
        </svg>`,
        ),
    },
    {
      id: "sample-light",
      name: "Sample Light Bar",
      imageUrl:
        "data:image/svg+xml;base64," +
        btoa(
          `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="80" viewBox="0 0 800 80">
          <rect width="800" height="80" fill="#f8fafc" stroke="#cbd5e1" stroke-width="2"/>
          <text x="30" y="48" font-family="Arial, sans-serif" font-size="28" fill="#0f172a" font-weight="600">Document Title</text>
        </svg>`,
        ),
    },
    // Add more styles here, for example:
    // { id: "logo", name: "Company Logo", imageUrl: "data:image/png;base64,iVBORw0KGgo..." }
    // or { id: "remote", name: "Remote Logo", imageUrl: "https://example.com/header.png" }
  ],

  // Default style selected on load
  defaultStyleId: "h1",

  // UI labels (fully configurable)
  ui: {
    dropPdf: "Drop PDF here or click to browse",
    dropImage: "Drop header image or click to browse",
    styleLabel: "Header style",
    pagesLabel: "Apply to pages",
    overlapLabel: "Overlap content (draw header on top of the page)",
    maxHeightLabel: "Max height (pt)",
    fitWidth: "Fit width",
    positionLabel: "Position",
    download: "Download stamped PDF",
    clear: "Clear",
    pagePrev: "◀",
    pageNext: "▶",
    statusReady: "Ready",
    statusNoPdf: "Drop or select a PDF to begin",
    statusProcessing: "Stamping PDF…",
    statusDone: "Download started",
  },

  // Technical
  maxFileSizeMb: 80,
  pdfLibVersion: "1.17.1",
  pdfJsVersion: "3.11.174",
};
