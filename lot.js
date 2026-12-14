/* ============================================================================
 *  Lot-Modus · Brustpunkt eines gewählten Athleten mit Lot auf den Boden
 *  (Portierung von LotTracker / zeichne_lot aus sprint_kraft_analyse.py)
 *
 *  Hilfe für den Zieleinlauf: In der Pause wird ein Athlet angetippt. Für das
 *  gerade angezeigte Bild wird seine Brustmitte (Mitte zwischen den Schultern
 *  ≈ Schlüsselbein) bestimmt und senkrecht nach unten bis auf Bodenhöhe
 *  gelotet. Die Markierung am Fußpunkt zeigt, wo der Athlet auf der Bahn
 *  gerade ist → beim Bild-für-Bild-Klicken nur prüfen, wann sie auf der
 *  Ziellinie liegt.
 *
 *  Gerechnet wird ausschließlich live für das aktuelle Bild (keine Vorab-
 *  Analyse). Die Pose-Erkennung selbst wird von außen als Funktion
 *  erkenne(roi) übergeben (roi = [x0, y0, x1, y1] oder null = ganzes Bild)
 *  und liefert je Person ein Array aus 33 Punkten [x, y] in Videopixeln.
 * ========================================================================= */
(function (global) {
  "use strict";

  const MAX_PERSONEN = 6;    // Kandidaten pro Bild (mehrere Athleten im Ziel)
  const BODEN_FENSTER = 20;  // Bilder (±) für die Bodenhöhe aus Fußkontakten
  const FARBE = "rgb(255,60,255)";        // Lot (magenta)
  const FARBE_WARN = "rgb(255,160,40)";   // unsichere Erkennung (orange)

  // MediaPipe-Indizes (33 Punkte): Fußpunkte = Knöchel, Fersen, Zehen
  const FUESSE = [27, 28, 29, 30, 31, 32];
  const KNOCHEN = [[11, 12], [11, 23], [12, 24], [23, 24], [11, 13], [13, 15],
                   [12, 14], [14, 16], [23, 25], [25, 27], [27, 29], [27, 31],
                   [24, 26], [26, 28], [28, 30], [28, 32]];

  const hyp = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  /** Quadratischer Ausschnitt mit Seitenlänge seite um (cx, cy), ans Bild geklemmt. */
  function roiUm(cx, cy, seite, W, H) {
    seite = Math.round(Math.min(Math.max(seite, 64), Math.max(W, H)));
    const x0 = Math.round(Math.min(Math.max(cx - seite / 2, 0), Math.max(0, W - seite)));
    const y0 = Math.round(Math.min(Math.max(cy - seite / 2, 0), Math.max(0, H - seite)));
    return [x0, y0, Math.min(W, x0 + seite), Math.min(H, y0 + seite)];
  }

  /** Brustpunkt, tiefster Fußpunkt (y), Körperhöhe einer Person. */
  function kennwerte(pts) {
    const brust = [(pts[11][0] + pts[12][0]) / 2, (pts[11][1] + pts[12][1]) / 2];
    let fussY = -Infinity;
    for (const i of FUESSE) fussY = Math.max(fussY, pts[i][1]);
    let kopfY = Infinity;
    for (const p of pts) kopfY = Math.min(kopfY, p[1]);
    return { brust, fussY, koerperH: Math.max(1, fussY - kopfY) };
  }

  function imPolygon(poly, x, y) {
    let drin = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-9) + xi) drin = !drin;
    }
    return drin;
  }

  /** Abstand des Tipps zum Körper: 0 im Rumpf, sonst zum nächsten Knochen / Kopf. */
  function abstandZumKoerper(pts, x, y) {
    if (imPolygon([pts[11], pts[12], pts[24], pts[23]], x, y)) return 0;
    let dMin = hyp(pts[0], [x, y]);                 // Kopf (Nase)
    for (const [a, b] of KNOCHEN) {
      const ax = pts[a][0], ay = pts[a][1];
      const sx = pts[b][0] - ax, sy = pts[b][1] - ay;
      const l2 = Math.max(1e-9, sx * sx + sy * sy);
      const t = Math.min(1, Math.max(0, ((x - ax) * sx + (y - ay) * sy) / l2));
      dMin = Math.min(dMin, Math.hypot(ax + t * sx - x, ay + t * sy - y));
    }
    return dMin;
  }

  /** Person, auf deren Körper getippt wurde – sonst null (z. B. verdeckter Athlet). */
  function unterKlick(kandidaten, x, y) {
    let bester = null, besteD = Infinity;
    for (const pts of kandidaten) {
      const kh = kennwerte(pts).koerperH;
      const d = abstandZumKoerper(pts, x, y);
      if (d > Math.max(12, 0.12 * kh)) continue;
      if (d < besteD) { bester = pts; besteD = d; }
    }
    return bester;
  }

  function ergebnis(pts, status) {
    const k = kennwerte(pts);
    return { pts, brust: k.brust, fussY: k.fussY, koerperH: k.koerperH, status };
  }
  function leer(status, brust = null) {
    return { pts: null, brust, fussY: null, koerperH: null, status };
  }

  /**
   * Zustand des Lot-Modus. Ergebnis je Bild (Cache), status:
   *   "ok" | "unsicher" (evtl. falsche Person) | "manuell" (Brust = Tipp-Punkt)
   *   | "klicken" (manueller Modus, Brust neu antippen) | "fehlt" (niemand erkannt)
   */
  class LotTracker {
    constructor(erkenne) {
      this.erkenne = erkenne;
      this.reset();
    }

    reset() {
      this.cache = new Map();      // Bild-Index → Ergebnis
      this.letzter = null;         // [Bild-Index, Ergebnis] mit gültigem Brustpunkt
      this.gewaehlt = false;
      this.bodenManuell = null;    // fest vorgegebene Bodenhöhe [px]
    }

    /** Tipp bei (x, y): Athleten wählen, sonst ist der Tipp-Punkt die Brust. */
    waehle(idx, x, y, W, H) {
      // Ganzes Bild plus Ausschnitte um den Tipp (kleine / verdeckte Athleten)
      let kandidaten = this.erkenne(null);
      for (const anteil of [0.45, 0.75]) {
        const seite = anteil * H;
        kandidaten = kandidaten.concat(this.erkenne(roiUm(x, y + 0.15 * seite, seite, W, H)));
      }
      const treffer = unterKlick(kandidaten, x, y);

      // Neue Auswahl → alte Ergebnisse verwerfen (andere Bahn = andere
      // Bodenhöhe). Ausnahme: weiter im manuellen Modus desselben Athleten.
      const warManuell = this.letzter && this.letzter[1].status === "manuell";
      if (!(treffer === null && warManuell)) this.cache = new Map();
      this.gewaehlt = true;
      const erg = treffer === null ? leer("manuell", [x, y]) : ergebnis(treffer, "ok");
      this.cache.set(idx, erg);
      this.letzter = [idx, erg];
      return erg;
    }

    /** Erwartete Brustposition: letzte Position + Geschwindigkeit (Nachbarbild). */
    vorhersage(idx) {
      const [lIdx, lErg] = this.letzter;
      for (const d of [1, -1]) {
        const nb = this.cache.get(lIdx - d);
        if (nb && nb.status === "ok") {
          const vx = (lErg.brust[0] - nb.brust[0]) / d, vy = (lErg.brust[1] - nb.brust[1]) / d;
          return [lErg.brust[0] + vx * (idx - lIdx), lErg.brust[1] + vy * (idx - lIdx)];
        }
      }
      return lErg.brust;
    }

    /** Gewählten Athleten in Bild idx wiederfinden (Ergebnis wird gemerkt). */
    aktualisiere(idx, W, H) {
      if (!this.gewaehlt || !this.letzter) return null;
      if (this.cache.has(idx)) {
        const erg = this.cache.get(idx);
        if (erg.status === "ok" || erg.status === "manuell") this.letzter = [idx, erg];
        return erg;
      }
      const [lIdx, lErg] = this.letzter;
      if (lErg.status === "manuell") {
        // Manueller Modus: kein automatisches Umspringen auf eine andere Person
        const erg = leer("klicken");
        this.cache.set(idx, erg);
        return erg;
      }
      const abstand = Math.max(1, Math.abs(idx - lIdx));
      const ziel = this.vorhersage(idx);
      const kh = lErg.koerperH || 0.5 * H;

      // Zuerst Ausschnitt um die erwartete Position, sonst das ganze Bild
      const seite = 2.0 * kh * (1 + 0.15 * Math.min(abstand, 10));
      let kandidaten = this.erkenne(roiUm(ziel[0], ziel[1] + 0.3 * kh, seite, W, H));
      if (!kandidaten.length) kandidaten = this.erkenne(null);
      if (!kandidaten.length) {
        const erg = leer("fehlt");
        this.cache.set(idx, erg);
        return erg;
      }
      let pts = kandidaten[0], dMin = Infinity;
      for (const p of kandidaten) {
        const d = hyp(kennwerte(p).brust, ziel);
        if (d < dMin) { dMin = d; pts = p; }
      }
      const erg = ergebnis(pts, "ok");
      // Großer Sprung gegenüber der Erwartung → evtl. falsche Person: anzeigen,
      // aber nicht als neuen Anker übernehmen
      if (hyp(erg.brust, ziel) > kh * (0.2 + 0.25 * abstand)) erg.status = "unsicher";
      this.cache.set(idx, erg);
      if (erg.status === "ok") this.letzter = [idx, erg];
      return erg;
    }

    /** Bodenhöhe [px]: fest vorgegeben, sonst tiefster Fußpunkt der Nachbarbilder. */
    boden(idx) {
      if (this.bodenManuell !== null) return { y: this.bodenManuell, quelle: "manuell" };
      const werte = [];
      for (const [i, e] of this.cache) {
        if (e.status === "ok" && Math.abs(i - idx) <= BODEN_FENSTER) werte.push(e.fussY);
      }
      if (!werte.length) return { y: null, quelle: "unbekannt" };
      return { y: Math.max(...werte), quelle: `auto (${werte.length} ${werte.length === 1 ? "Bild" : "Bilder"})` };
    }
  }

  /**
   * Lot einzeichnen: gewählter Athlet (dünnes Skelett), Brustpunkt, senkrechtes
   * Lot bis zur Bodenhöhe mit Querlinie. s = Canvas-Pixel pro CSS-Pixel, damit
   * Linien und Schrift auch bei hochauflösenden Videos gut sichtbar sind.
   */
  function zeichne(ctx, tracker, idx, s = 1) {
    const erg = tracker.gewaehlt ? tracker.cache.get(idx) : null;
    if (!erg) return;
    const farbe = erg.status === "unsicher" ? FARBE_WARN : FARBE;

    if (erg.pts) {
      ctx.lineWidth = 1.5 * s;
      ctx.strokeStyle = farbe;
      ctx.beginPath();
      for (const [a, b] of KNOCHEN) {
        ctx.moveTo(erg.pts[a][0], erg.pts[a][1]);
        ctx.lineTo(erg.pts[b][0], erg.pts[b][1]);
      }
      ctx.stroke();
    }
    if (!erg.brust) return;

    const [bx, by] = erg.brust;
    const boden = tracker.boden(idx);
    const linie = (x1, y1, x2, y2, breite) => {
      ctx.lineCap = "round";
      ctx.strokeStyle = "rgba(0,0,0,0.85)"; ctx.lineWidth = breite + 2.5 * s;
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
      ctx.strokeStyle = farbe; ctx.lineWidth = breite;
      ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
    };
    const text = (t, x, y) => {
      ctx.font = `bold ${Math.round(13 * s)}px sans-serif`;
      ctx.lineWidth = 3 * s; ctx.strokeStyle = "rgba(0,0,0,0.9)";
      ctx.strokeText(t, x, y);
      ctx.fillStyle = farbe; ctx.fillText(t, x, y);
    };

    if (boden.y !== null) {
      linie(bx, by, bx, boden.y, 2 * s);                         // Lot
      const halb = Math.max(25 * s, 0.3 * (erg.koerperH || 0.25 * ctx.canvas.height));
      linie(bx - halb, boden.y, bx + halb, boden.y, 3.5 * s);    // Markierung am Boden
      ctx.fillStyle = "#fff";
      ctx.beginPath(); ctx.arc(bx, boden.y, 3.5 * s, 0, 2 * Math.PI); ctx.fill();
      text("Lot", bx + halb + 5 * s, boden.y + 5 * s);
    } else {
      // Bodenhöhe unbekannt: gestrichelt bis zum Bildrand
      ctx.setLineDash([8 * s, 8 * s]);
      ctx.strokeStyle = farbe; ctx.lineWidth = 2 * s;
      ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(bx, ctx.canvas.height); ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.fillStyle = "#fff";
    ctx.beginPath(); ctx.arc(bx, by, 7 * s, 0, 2 * Math.PI); ctx.fill();
    ctx.fillStyle = farbe;
    ctx.beginPath(); ctx.arc(bx, by, 5 * s, 0, 2 * Math.PI); ctx.fill();
    text("Brust", bx + 10 * s, by - 8 * s);
  }

  global.SPRINT = global.SPRINT || {};
  global.SPRINT.lot = { LotTracker, zeichne, roiUm, kennwerte, MAX_PERSONEN };
})(window);
