# OctaSlice

**100% in-browser pre-sliced track builder for the Elektron Octatrack DPS-1.**

Drag and drop full techno WAV tracks directly in your browser to automatically detect BPM, align the 4/4 bar grid, segment musical sections across **100% of the track** with click-free **`Start → Loop → End`** markers, audition live with 1-bar quantized slice triggering, and export ready-to-load **44.1 kHz PCM `.wav` + verified 832-byte `.ot`** files.

## Features
- **100% Client-Side DSP**: Zero backend, zero uploads — audio never leaves your browser.
- **Full-Track Contiguous Slicing (`100% Covered`)**: Every slice `Start` aligns to musical entry points (Intro, Kick Entry, Hats/Perc, Breakdown, Drop, Outro) while its tail `Loop → End` repeats seamlessly on the Octatrack.
- **Tunable Slicing Controls**: Live `Min loop` (`2` / `4` / `8` / `16` bars), `Span`, `Sensitivity`, `Distinct` similarity deduplication, and `Max` slice count.
- **Authentic Octatrack `.ot` Binary Output**: Writes exact 832-byte Big-Endian `FORM / DPS1 / SMPA` sidecar files with 64-slice `Start / End / Loop` coordinates and validated 16-bit payload checksums.
- **Live Slice Audition & Seam Check**: Test-drive progressing through your track with 1-bar quantized triggering (`1–9, 0`, `[` `]`, `Space`) and jump 1.6s before `End` (`L`) to verify zero-click loop wraparound.
- **Multi-Track Crate & Batch Export**: Accumulate an entire set and export as a zero-copy `.zip` bundle (with `SETLIST_SLICES.txt`) or write directly to your Octatrack CF card folder via the File System Access API.

## Using Exported Files on Octatrack
1. Copy the exported `.wav` and matching `.ot` pairs into your Octatrack `AUDIO` folder.
2. Load a track into a Static slot (`SRC → Slot List`).
3. In **SRC Setup**, set **`SLIC = ON`**, **`LOOP = AUTO`** (or `ON`), and **`LEN = SLICE`**.
4. Press **`FUNC + DOWN → SLICE`** trig mode to perform and progress slices live.
