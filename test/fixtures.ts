// Small PowerPoint files made here, so the tests need no files from elsewhere.
import { zipSync, strToU8 } from 'fflate';

const P = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"';
const rels = (items: [string, string, string?][]) =>
  `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items
    .map(([id, target, mode]) => `<Relationship Id="${id}" Type="x" Target="${target}"${mode ? ` TargetMode="${mode}"` : ''}/>`).join('')}</Relationships>`;

export interface FixtureSlide { hidden?: boolean; notes?: string; clips?: string }

/** A .pptx with the given slides. notes is the inside of the notes' txBody; clips goes in the slide's spTree. */
export function makePptx(slides: FixtureSlide[], extra: Record<string, Uint8Array> = {}): Uint8Array {
  const files: Record<string, Uint8Array> = {
    'docProps/core.xml': strToU8('<?xml version="1.0"?><cp:coreProperties xmlns:cp="x" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Fixture deck</dc:title></cp:coreProperties>'),
    'ppt/presentation.xml': strToU8(`<?xml version="1.0"?><p:presentation ${P}><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 1}"/>`).join('')}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/></p:presentation>`),
    'ppt/_rels/presentation.xml.rels': strToU8(rels(slides.map((_, i) => [`rId${i + 1}`, `slides/slide${i + 1}.xml`]))),
    ...extra,
  };
  slides.forEach((s, i) => {
    const n = i + 1;
    files[`ppt/slides/slide${n}.xml`] = strToU8(`<?xml version="1.0"?><p:sld ${P}${s.hidden ? ' show="0"' : ''}><p:cSld><p:spTree>${s.clips ?? ''}</p:spTree></p:cSld>${s.clips ? CLIP_TIMING : ''}</p:sld>`);
    const r: [string, string, string?][] = [];
    if (s.notes !== undefined) {
      r.push(['rIdN', `../notesSlides/notesSlide${n}.xml`]);
      files[`ppt/notesSlides/notesSlide${n}.xml`] = strToU8(`<?xml version="1.0"?><p:notes ${P}><p:cSld><p:spTree><p:sp><p:nvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr></p:sp><p:sp><p:nvSpPr><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr><p:txBody>${s.notes}</p:txBody></p:sp></p:spTree></p:cSld></p:notes>`);
    }
    if (s.clips) r.push(['rIdV', '../media/clip.mp4'], ['rIdY', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'External']);
    files[`ppt/slides/_rels/slide${n}.xml.rels`] = strToU8(rels(r));
  });
  return zipSync(files);
}

/** A video in the file, started on click, and a YouTube video that plays by itself. */
export const CLIPS = `
<p:pic><p:nvPicPr><p:cNvPr id="4" name="Clip"/><p:cNvPicPr/><p:nvPr><a:videoFile r:link="rIdV"/><p:extLst><p:ext><p14:media r:embed="rIdV"><p14:trim st="1500" end="500"/></p14:media></p:ext></p:extLst></p:nvPr></p:nvPicPr>
<p:spPr><a:xfrm><a:off x="1219200" y="685800"/><a:ext cx="6096000" cy="3429000"/></a:xfrm></p:spPr></p:pic>
<p:pic><p:nvPicPr><p:cNvPr id="5" name="Tube"/><p:cNvPicPr/><p:nvPr><a:videoFile r:link="rIdY"/></p:nvPr></p:nvPicPr></p:pic>`;

const CLIP_TIMING = `<p:timing><p:tnLst><p:par><p:cTn id="1" nodeType="tmRoot"><p:childTnLst><p:seq><p:cTn id="2" nodeType="mainSeq"><p:childTnLst>
<p:par><p:cTn id="3"><p:childTnLst><p:par><p:cTn id="4" nodeType="afterEffect"><p:childTnLst><p:cmd type="call" cmd="playFrom(0.0)"><p:cBhvr><p:tgtEl><p:spTgt spid="5"/></p:tgtEl></p:cBhvr></p:cmd></p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par>
<p:par><p:cTn id="5"><p:childTnLst><p:par><p:cTn id="6" nodeType="clickEffect"><p:childTnLst><p:cmd type="call" cmd="playFrom(0.0)"><p:cBhvr><p:tgtEl><p:spTgt spid="4"/></p:tgtEl></p:cBhvr></p:cmd></p:childTnLst></p:cTn></p:par></p:childTnLst></p:cTn></p:par>
</p:childTnLst></p:cTn></p:seq>
<p:video><p:cMediaNode vol="50000" mute="1"><p:cTn id="9" repeatCount="indefinite"/><p:tgtEl><p:spTgt spid="4"/></p:tgtEl></p:cMediaNode></p:video>
</p:childTnLst></p:cTn></p:par></p:tnLst></p:timing>`;
