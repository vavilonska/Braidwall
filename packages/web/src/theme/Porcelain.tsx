import { memo, useId } from 'react';
import { projectPattern, type Pattern } from './pattern.ts';

const series = (n: number) => Array.from({ length:n }, (_, i) => i);
const deep = '#0e306e';
const blue = '#1b4f99';
const glaze = '#fbfefd';
const tint = '#5486b9';
type Layer = { id: string; design: Pattern };

// The edge of the drawing is the silhouette of the ink itself. All fills,
// stippling and local paint servers sit on a transparent 480 × 380 canvas.
export const Porcelain = memo(function Porcelain({projectId, variation = 0}: {
  projectId: string; variation?: number;
}) {
  const id = useId();
  const design = projectPattern(projectId, variation);
  const Painting = paintings[design.motif];
  return <svg viewBox="0 0 480 380" className="porcelain-mark" aria-hidden="true" focusable="false" data-motif={design.motif}>
    <defs>
      <linearGradient id={id+'ink'} x1=".1" y1="1" x2=".8" y2="0">
        <stop stopColor={deep}/><stop offset=".37" stopColor={blue}/>
        <stop offset=".68" stopColor="#487db7"/><stop offset="1" stopColor="#afcfea"/>
      </linearGradient>
      <linearGradient id={id+'white'} x1=".3" y1="1" x2=".6" y2="0">
        <stop stopColor="#2456a2"/><stop offset=".31" stopColor="#8db5d8"/>
        <stop offset=".74" stopColor="#eef7fa"/><stop offset="1" stopColor={glaze}/>
      </linearGradient>
      <linearGradient id={id+'haze'} x2="0" y2="1">
        <stop stopColor="#2a60a1"/><stop offset=".4" stopColor="#6b9ac8"/>
        <stop offset="1" stopColor="#ccdeec" stopOpacity="0"/>
      </linearGradient>
      <linearGradient id={id+'wash'} x1="0" y1=".2" x2="1" y2=".67">
        <stop stopColor="#12387c"/><stop offset=".14" stopColor={blue}/>
        <stop offset=".48" stopColor="#729fcc"/><stop offset=".81" stopColor="#3264a4"/>
        <stop offset="1" stopColor="#102f6c"/>
      </linearGradient>
      <filter id={id+'brush'} x="-6%" y="-8%" width="112%" height="116%" colorInterpolationFilters="sRGB">
        <feTurbulence baseFrequency=".061" seed={design.grain} type="fractalNoise" numOctaves="3" result="grain"/>
        <feDisplacementMap in="SourceGraphic" in2="grain" scale="3.6" xChannelSelector="R" yChannelSelector="G"/>
      </filter>
    </defs>
    <g filter={'url(#'+id+'brush)'} transform={design.mirror ? 'translate(480 0) scale(-1 1)' : undefined}
      strokeLinecap="round" strokeLinejoin="round">
      <Painting id={id} design={design}/>
    </g>
  </svg>;
});

// Fine strokes and distant elements shared between landscapes.
function Mist({id,design}: Layer) {
  return <g>
    <defs>
      <g id={id+'isle'}>
        <path d="M-8 2Q3 -5 21 -6L35 -14L53 -17L75 -11L92 -5L134 1Z" fill={blue}/>
        {series(10).map(i=><path key={i} d="M-5 0L-2 -9L-4 -8L0 -25L5 -8L3 -9L6 0Z"
          transform={'translate('+(28+i*5.2)+' '+(-12+Math.abs(i-4))+') scale(1 '+(.58+((i+design.grain)*23%43)/42)+')'} fill={i%2?blue:deep}/>)}
        <path d="M-24 5H146M3 10H72M46 15H91" stroke={tint} strokeWidth="2" fill="none"/>
      </g>
    </defs>
    <g fill={'url(#'+id+'haze)'} opacity={design.wash} transform={'translate(0 '+design.lift+')'}>
      <path d="M16 201L58 176L71 161L87 162L117 140L131 144L154 126L172 140L198 142L213 164L243 177L263 169L285 173L311 139L331 133L353 108L365 130L377 125L403 159L421 162L461 202L398 240L95 250Z"/>
      <path d="M20 207L59 189L73 176L90 185L114 168L141 209L185 199L208 215L238 209L263 188L275 197L302 174L312 181L330 150L350 156L365 142L380 167L393 168L419 202L456 213L409 241H45Z" opacity=".83"/>
      <path d="M315 160L350 112L342 135L335 139L334 148L330 146M359 155L362 119L368 139L369 136L385 161" stroke={tint} strokeWidth="2.4" fill="none"/>
      <path d="M31 194Q152 167 237 192Q126 176 31 194M222 168Q287 161 421 174L361 174L315 181Z" fill={glaze}/>
    </g>
    <g opacity=".8">
      <use href={'#'+id+'isle'} transform="translate(58 231) scale(.72 .66)"/>
      <use href={'#'+id+'isle'} transform="translate(310 218) scale(.92 .8)"/>
    </g>
  </g>;
}

function Flock({id,design}: Layer) {
  return <g transform={'translate('+(103+design.offset)+' '+(98+design.lift)+') rotate('+design.angle+')'}>
    <defs>
      <g id={id+'bird'} fill={deep}>
        <path d="M-22 -7Q-8 -9 0 1Q9 -14 24 -11Q12 -9 1 10Q-6 -3 -22 -7"/>
        <path d="M-2 4L4 12L2 3"/>
      </g>
    </defs>
    <use href={'#'+id+'bird'} transform={'scale('+design.scale+')'}/>
    <use href={'#'+id+'bird'} transform="translate(37 -22) rotate(12) scale(.65)"/>
    {design.accent !== 1 && <use href={'#'+id+'bird'} transform="translate(-31 -25) rotate(-18) scale(.51)"/>}
    {design.accent === 2 && <use href={'#'+id+'bird'} transform="translate(19 -41) scale(.42)"/>}
  </g>;
}

function Sail({id,design}: Layer) {
  const ink = 'url(#'+id+'ink)';
  return <g>
    <Flock id={id} design={design}/>
    <g stroke={tint} fill="none" strokeWidth="2.5">
      <path d="M31 261Q118 255 171 263M16 278Q64 274 115 278M34 286H75M70 297L123 296M345 238H449M372 245L419 244M378 268L461 266M371 281H427"/>
      {series(15).map(i=>{
        const x = 46 + (i*71+design.grain) % 302;
        return <path key={i} d={'M'+x+' '+(291+(i*29)%42)+'q'+(12+i%4*8)+' -3 '+(24+i%4*16)+' 0'}
          opacity={.28+i%5/9} strokeWidth={i%3+1.4}/>;
      })}
    </g>
    <g transform={'translate('+design.offset/2+' 0)'}>
      <defs>
        <g id={id+'sail'}>
          <path d="M0 0Q91 38 108 161L-4 191Q24 95 0 0Z" fill={ink} stroke={deep} strokeWidth="3.7"/>
          <path d="M5 7Q47 92 9 182L-2 188Q21 101 5 7M6 10Q73 58 90 162Q65 76 6 10" fill="#a7cfe4" opacity=".68"/>
          {series(7).map(i=>{
            const y = 26+23*i, x = 5+6*Math.sin(i*.55), w=[30,48,63,76,87,96,106][i];
            return <g key={i}>
              <path d={'M'+(x-6)+' '+(y+3)+'Q'+(x+w*.42)+' '+(y-6)+' '+(w+3)+' '+(y-3*i+1)} stroke={deep} strokeWidth="5.5" fill="none"/>
              <path d={'M'+(x-4)+' '+y+'Q'+(x+w*.42)+' '+(y-8)+' '+(w+3)+' '+(y-3*i-1)} stroke={glaze} strokeWidth="2.8" fill="none"/>
            </g>;
          })}
          <path d="M3 3Q36 87 2 185" stroke={glaze} strokeWidth="2.5" fill="none"/>
        </g>
      </defs>
      <g stroke={deep} fill="none">
        <path d="M237 30L218 264M152 89L140 263" strokeWidth="6"/>
        <path d="M321 135L316 256" strokeWidth="4"/>
        <path d="M62 254L150 95L219 251L238 32L311 213L411 217M143 246L235 40M159 109L224 79M229 227L369 254M320 135L390 243" strokeWidth="2"/>
      </g>
      <path fill={deep} d="M238 33C211 9 195 53 158 29C187 66 211 32 237 48M152 92Q136 83 107 101Q135 96 151 103"/>
      <use href={'#'+id+'sail'} transform="translate(147 105) scale(-.68 .72) rotate(-4)"/>
      <use href={'#'+id+'sail'} transform={'translate(238 45) skewX('+(-5+design.angle/3)+')'}/>
      <use href={'#'+id+'sail'} transform="translate(324 142) scale(.47 .5)"/>
      <g fill={glaze} stroke={deep} strokeWidth="3.5">
        <path d="M110 268V240H196V268M228 267V237H317V267"/>
        <path d="M91 241Q118 229 137 228L171 226L208 239ZM217 238L249 223H280L325 238Z" fill={blue}/>
        <path d="M115 243H190V259H115ZM235 240H313V260H235Z" fill={ink}/>
        <path d="M126 244V257M141 244V257M156 244V257M171 244V257M247 241V257M264 241V257M280 241V257M297 241V257" stroke={glaze} strokeWidth="3"/>
      </g>
      <path d="M55 237Q121 270 271 256Q370 253 416 218Q388 261 347 271L314 294L130 291Q82 281 55 237Z"
        stroke={deep} strokeWidth="4" fill={'url(#'+id+'wash)'}/>
      <path d="M71 249Q162 278 326 256L398 232M122 280Q183 288 317 281M100 259L109 273M123 263L130 280M143 266L148 281M163 269L165 283M184 269L185 284M204 268V284M228 268L225 284M252 266L248 283M277 264L270 282M301 260L294 281M325 257L312 278"
        stroke={glaze} fill="none" strokeWidth="2.6"/>
      <path d="M85 272Q179 294 358 265L317 292H130Z" fill={deep}/>
      <path d="M61 293Q147 287 189 294T342 291Q368 288 402 292L337 296L310 302L167 301L139 297Z" fill={blue}/>
      <path d="M159 309L286 310M202 318L305 317M182 327H249M217 335L258 336M196 343H232M213 351H228"
        stroke={'url(#'+id+'haze)'} strokeWidth="5.5" fill="none"/>
      <path d="M210 304H340M133 315H187M97 305L125 304M353 303L410 302M78 319H121" stroke={blue} fill="none" strokeWidth="2.2"/>
    </g>
  </g>;
}

function Blossoms({id}: Layer) {
  return <defs>
    <g id={id+'leaf'}>
      <path d="M0 0Q11 -24 37 -21Q45 -20 60 -30C45 -16 41 5 0 0Z" fill={'url(#'+id+'ink)'} stroke={blue} strokeWidth="1.9"/>
      <path d="M0 0Q15 -9 49 -21M12 -6L25 -17M21 -9L35 -9" stroke={glaze} strokeWidth="1.65" fill="none"/>
    </g>
    <g id={id+'flower'}>
      {series(5).map(i=><g key={i} transform={'rotate('+72*i+')'}>
        <path d="M-5 0C-28 -13 -24 -36 -7 -35C9 -42 24 -31 18 -15Q14 -6 6 0Z"
          fill={'url(#'+id+'white)'} stroke={blue} strokeWidth="2.8"/>
        <path d="M-14 -23Q-11 -12 -2 -8M4 -12L9 -24M-1 -13L-1 -30" fill="none" stroke={tint} strokeWidth="1.4"/>
      </g>)}
      <circle r="10" fill={deep}/>
      {series(11).map(i=><g key={i} transform={'rotate('+i*360/11+')'}>
        <path d="M0 -6V-17" stroke={deep} strokeWidth="1.5"/>
        <circle cy="-18" r={i%2?2.3:1.9} fill={deep}/>
      </g>)}
      <path d="M-5 -5L4 3M-5 4L3 -3" stroke={glaze} strokeWidth="2.7"/>
    </g>
    <g id={id+'bud'}>
      <path d="M2 5C-20 -7 -16 -28 -1 -27C17 -26 17 -5 2 5Z" fill={'url(#'+id+'white)'} stroke={blue} strokeWidth="2.5"/>
      <path d="M-16 -10L-2 -4L-1 -14L5 -5L16 -12L8 2L1 6L-10 2Z" fill={deep}/>
    </g>
  </defs>;
}

function Plum({id,design}: Layer) {
  const ink = 'url(#'+id+'ink)';
  return <g>
    <Blossoms id={id} design={design}/>
    <g fill={deep}>
      <path d="M24 334Q64 302 89 300L105 280Q162 276 186 250Q226 225 259 237Q280 243 297 228Q343 211 369 184L397 177L448 132L416 169L383 189L359 207L321 224L294 242L277 243L264 251L258 245Q219 242 202 257L175 284L139 290L107 310L93 308L69 322Z"/>
      <path d="M143 289Q139 258 112 242L99 211L83 194L91 192L109 207L117 236L136 246L126 221L150 254L159 273Z"/>
      <path d="M332 218L341 190L338 147L357 105L355 77L374 38L366 77L365 109L349 148L357 187Z"/>
      <path d="M347 162L329 147L314 139L303 120L323 135L349 146ZM366 190L395 186L423 196L459 176L424 202L388 194L351 205ZM116 273L86 244L45 237L83 249L103 266Z"/>
      <path d="M85 317L155 310L193 285L234 299L260 290L233 305L195 296L156 318L141 315Z"/>
    </g>
    <g stroke={tint} strokeWidth="3" fill="none">
      <path d="M39 330L71 311L96 307L111 290L152 286L185 265M70 317L101 300L125 289M151 265L134 254L112 235M343 203L350 178L345 148L356 118"/>
      <path d="M90 326L124 304M50 320L86 303M157 279L208 242M273 240L314 227L336 213"/>
    </g>
    <g transform={'translate(0 '+design.lift/3+')'}>
      {[[101,300,139,.81],[114,298,48,1],[111,238,184,.91],[151,274,-70,.89],[216,295,91,.7],
        [347,133,-92,.86],[367,105,-1,1.06],[404,175,-27,.86],[361,198,72,.9],[85,193,-63,.72],[352,101,-85,.69]].map(([x,y,a,s],i)=>
        <use key={i} href={'#'+id+'leaf'} transform={'translate('+x+' '+y+') rotate('+(a+design.angle)+') scale('+s+')'}/>)}
      {[[102,282,.94],[158,307,.66],[113,223,.61],[344,156,.7],[393,120,1.05],[372,192,.85],[374,65,.53]].map(([x,y,s],i)=>
        <use key={i} href={'#'+id+'flower'} transform={'translate('+x+' '+y+') rotate('+(i*41+design.angle)+') scale('+(s*design.scale)+')'}/>)}
      {[[75,238,-48],[87,195,-32],[191,302,116],[140,226,-8],[367,65,41],[406,185,94],[339,118,-38],[363,46,-41]].map(([x,y,a],i)=>
        <use key={i} href={'#'+id+'bud'} transform={'translate('+x+' '+y+') rotate('+a+') scale('+(i%2?.7:.93)+')'}/>)}
    </g>
    <g stroke={deep} strokeWidth="4" fill="none">
      <path d="M214 191L216 215L215 240L207 241L205 247M216 239L225 237L229 242M238 193L232 214L245 239L257 236L260 242M245 236L239 239L237 244"/>
    </g>
    <g transform={'translate(-14 0) rotate('+design.angle*.47+' 226 201)'}>
      <path d="M186 157Q120 125 41 152Q59 154 95 165Q59 165 31 179Q97 185 136 178L57 198Q124 201 193 184Z" fill={deep}/>
      <path d="M59 151Q104 153 168 167M52 177Q140 169 170 174M91 194L159 178" fill="none" stroke="#83afd3" strokeWidth="2.7"/>
      <path d="M127 166Q155 135 211 120Q223 110 228 85C238 47 290 53 303 83Q315 103 287 128C315 175 268 231 215 210Q174 190 127 166Z"
        fill={'url(#'+id+'white)'} stroke={deep} strokeWidth="3.8"/>
      <path d="M172 141Q208 119 219 108Q239 32 289 68Q309 79 305 99Q278 92 258 112L243 102L259 123Q278 138 287 127L286 141Q264 153 247 143L225 157Z" fill={deep}/>
      <path d="M237 79Q263 58 286 75M224 112L240 89M245 88Q259 77 271 81" stroke="#6495c0" strokeWidth="3.5" fill="none"/>
      <path d="M298 83L337 69L304 94L334 93L302 102L293 95Z" fill={deep}/>
      <path d="M254 107Q272 89 293 105Q277 126 260 118Z" fill={glaze}/>
      <path d="M256 101L274 94L285 96" fill="none" stroke={blue} strokeWidth="2"/>
      <circle cx="281" cy="84" r="8.5" fill={glaze}/><circle cx="282" cy="84" r="6.4" fill="#081c3d"/>
      <circle cx="284" cy="81" r="2.6" fill={glaze}/>
      <path d="M233 126Q255 144 231 168Q185 199 98 164L137 159L105 145Q130 146 172 129Q194 113 233 126Z" fill={ink} stroke={deep} strokeWidth="3.5"/>
      <path d="M207 121Q158 137 125 149L154 152L106 163Q172 185 207 161L197 143Z" fill={deep}/>
      <path d="M132 162L182 151M126 149L179 139M157 170L198 155M177 173L213 159M193 132L174 143L194 145L183 153L208 152L200 164Q235 157 231 139"
        stroke={glaze} fill="none" strokeWidth="3"/>
      <path d="M199 131Q204 138 213 133Q212 144 221 139M211 128L218 131" stroke={blue} fill="none" strokeWidth="4"/>
      <path d="M232 187Q256 177 262 168M227 196Q253 192 269 178M248 194L260 189M236 179L248 171"
        stroke={tint} strokeWidth="2.4" fill="none"/>
    </g>
    {series(3+design.accent).map(i=>
      <path key={i} transform={'translate('+(265+i*34+design.offset)+' '+(i%2?277:318+design.lift)+') rotate('+(45+i*53)+')'}
        d="M0 0Q-10 -21 6 -16Q12 -9 0 0Z" fill={ink} opacity={.45+.1*i}/>)}
  </g>;
}

const paintings = {
  归帆:Sail, 梅雀:Plum, 竹石:Bamboo, 荷塘:Lotus, 花蝶:Butterfly, 楼阁:Pavilion, 云鹤:Crane, 游鲤:Koi,
};

function Rocks({id}: Layer) {
  return <g>
    <path fill={'url(#'+id+'ink)'} stroke={deep} strokeWidth="3.2"
      d="M-10 0L5 -19L29 -21L32 -39L54 -48L61 -75L98 -88L127 -64L119 -43L158 -48L175 -36L180 -25L207 -19L223 0Z"/>
    <path d="M12 -3L34 -14L55 -15L69 -37L85 -45L80 -54L99 -77L55 -52L55 -33L42 -29L37 -19L20 -16M109 -71L99 -44L86 -31L110 -33L120 -44L114 -64M123 -30L153 -44L168 -26L142 -33L127 -19L104 -11L134 -22L126 -28M179 -24L178 -12L201 -12L211 -3"
      fill="#e2f1f8"/>
    <path d="M30 -3L60 -10L69 -22L98 -25M64 -69L91 -78L74 -63L67 -46M100 -31L92 -17L72 -12M123 -36L146 -43M155 -23L167 -14L163 -6M29 -16L6 -12"
      stroke={deep} strokeWidth="3.3" fill="none"/>
    <path d="M-20 5H249M26 13L127 10M173 13H213M68 22H147" fill="none" stroke={blue} strokeWidth="2.8"/>
  </g>;
}

function Pavilion({id,design}: Layer) {
  const ink = 'url(#'+id+'ink)';
  return <g>
    <Mist id={id} design={design}/>
    <Flock id={id} design={design}/>
    <defs>
      <g id={id+'roof'}>
        <path d="M-120 -27C-88 -4 -29 -27 0 -52C39 -24 80 -6 120 -27L104 -8L69 4H-69L-105 -8Z" fill={ink} stroke={deep} strokeWidth="3.6"/>
        <path d="M-105 -17Q-75 -5 -32 -14H32Q75 -5 105 -17M-87 -8L-56 -6H56L87 -8" fill="none" stroke={glaze} strokeWidth="2.7"/>
        <path d="M-78 4H78L62 12H-62ZM-121 -28L-124 -38L-109 -24M121 -28L124 -38L109 -24" fill={deep}/>
        {series(7).map(i=><path key={i} d={'M'+(i-3)*6+' -35L'+(i-3)*14+' -17'} stroke={blue} strokeWidth="2"/>)}
        <path d="M-94 -7V11M94 -7V11" stroke={deep} strokeWidth="2.4"/>
        <path d="M-94 9L-101 20H-88ZM94 9L87 20H101Z" fill={deep}/>
      </g>
      <g id={id+'pine'} fill={blue}>
        {series(25).map(i=><path key={i}
          d={'M0 9L'+(i-12)*2.35+' '+(-16+Math.abs(i-12)*.85+(i*37%8))+'L2 10Z'}
          stroke={i%2 ? blue : deep} strokeWidth="3"/>)}
        <path d="M-26 -2Q0 -12 27 -4L4 10Z" fill={deep}/>
        <path d="M-23 -6L-6 4M-5 -11L0 4M13 -7L6 3" stroke="#76a1c4" strokeWidth="1.9" fill="none"/>
      </g>
    </defs>
    <path d="M118 268Q139 250 205 244L319 248L415 284H118Z" fill={ink}/>
    <g transform={'translate('+(266+design.offset/2)+' 248) scale(1 '+(.955+design.lift/195)+')'}>
      <path d="M0 -210V-184M-11 -187H11M-5 -197H5" stroke={deep} strokeWidth="4.5"/>
      <circle cy="-216" r="6" fill={blue}/>
      {[0,1,2].map(i=><g key={i} transform={'translate(0 '+(-144+60*i)+') scale('+(i*.16+.61)+' 1)'}>
        <path d="M-65 -2H65V47H-65Z" stroke={deep} strokeWidth="5" fill={glaze}/>
        <path d="M-54 7H54V34H-54Z" fill={ink}/>
        {series(7).map(j=><path key={j} d={'M'+((j-3)*15)+' 6v27'} stroke={glaze} strokeWidth={j%2 ? 2.5 : 4.6}/>)}
        <path d="M-67 5V36H67V5M-79 24H79M-83 38H83M-76 21V37M76 21V37M-53 21V37M53 21V37" stroke={deep} strokeWidth="3.5" fill="none"/>
        <use href={'#'+id+'roof'} transform="translate(0 -8)"/>
      </g>)}
      <path d="M-87 19H87M-98 25L92 26M-102 32H106" stroke={deep} strokeWidth="5.5"/>
    </g>
    <g transform="translate(43 316) scale(.98 .84)"><Rocks id={id} design={design}/></g>
    <g transform="translate(424 294) scale(-.73 .68)"><Rocks id={id} design={design}/></g>
    <path d="M103 267Q156 240 124 202T123 148L139 134L125 154Q116 175 145 201Q177 244 121 274Z" fill={deep}/>
    <path d="M133 221Q114 187 86 195L73 179M112 178L95 160L79 165M134 196Q149 170 170 179M138 240L181 213L210 214" fill="none" stroke={deep} strokeWidth="5.3"/>
    {[[109,131,1.04],[145,136,.93],[112,149,1.23],[83,157,1.24],[123,164,.7],[69,178,1.24],
      [96,190,.94],[148,170,.78],[172,175,.7],[180,211,1.1],[203,202,.7],[171,224,.86],
      [361,244,1.25],[389,224,1.48],[405,243,1.01],[345,233,.78]].map(([x,y,s],i)=>
      <use key={i} href={'#'+id+'pine'} transform={'translate('+x+' '+y+') rotate('+(design.angle+(i%4-1.5)*7)+') scale('+s+')'}/>)}
    <g fill="none" stroke={blue} strokeWidth="2.7">
      <path d="M206 298H286M285 311H388M243 321H326M351 319H400M217 335H283M260 346H320M140 347H190M56 342H92"/>
      <path d="M242 296H292M251 308H309M220 315H266M212 331H264M238 341H299M220 352H261" stroke={tint} strokeWidth="5.8" opacity={design.wash}/>
    </g>
  </g>;
}

function Bamboo({id,design}: Layer) {
  return <g transform="translate(39 19) scale(.92 .94)">
    <defs>
      <g id={id+'blade'}>
        <path d="M0 0Q25 -24 83 -16C44 -16 44 7 0 0Z" fill={'url(#'+id+'ink)'}/>
        <path d="M8 -2Q29 -8 51 -12" fill="none" stroke="#e0edf7" strokeWidth="1.35"/>
      </g>
      <g id={id+'tuft'}>
        {[[-18,.9],[3,1.21],[26,1.06],[58,.87],[87,.72]].map(([a,s],i)=>
          <use key={i} href={'#'+id+'blade'} transform={'rotate('+(a+(i-2)*design.angle/3)+') scale('+s+')'}/>)}
      </g>
      <g id={id+'cane'} fill={'url(#'+id+'wash)'}>
        {series(4).map(i=><g key={i} transform={'translate(0 '+(-i*70)+') scale('+(1-i*.11)+' 1)'}>
          <path d="M-10 0Q-7 -31 -10 -64Q-7 -68 10 -64Q7 -38 10 -1Q-4 -7 -10 0Z"/>
          <path d="M-15 -68Q-3 -73 15 -69L10 -63L-6 -67L-13 -64ZM-8 -65L-16 -76L-5 -70Z" fill={deep}/>
          <path d="M-5 -9V-60" fill="none" stroke="#cadfeb" strokeWidth="2.2"/>
        </g>)}
      </g>
    </defs>
    <g transform={'translate('+(187+design.offset)+' 298) rotate(-26) scale(.91 .77)'} opacity={design.wash}>
      <use href={'#'+id+'cane'}/>
      <use href={'#'+id+'tuft'} transform="translate(0 -218) rotate(-23) scale(.86)"/>
      <use href={'#'+id+'tuft'} transform="translate(-7 -159) rotate(19) scale(-1 1)"/>
      <use href={'#'+id+'tuft'} transform="translate(4 -123) rotate(12) scale(.98)"/>
    </g>
    <path fill="none" stroke={blue} strokeWidth="4" d="M212 182L258 136L303 123L331 90L366 85M266 132L297 144L326 141M208 161L164 135L136 97M189 235L113 196L88 199M279 194L332 179L373 193"/>
    <use href={'#'+id+'cane'} transform="translate(248 305) rotate(17) scale(.84 .77)"/>
    <use href={'#'+id+'cane'} transform="translate(191 310) rotate(6)"/>
    {[[221,46,-6,1.06],[217,85,173,.89],[136,98,204,.86],[167,133,157,1],
      [359,87,-12,.93],[326,138,11,1.13],[266,137,24,.94],[296,144,71,.83],
      [110,197,169,.86],[109,197,50,.87],[373,194,39,.9],[331,182,70,.94]].map(([x,y,a,s],i)=>
      <use key={i} href={'#'+id+'tuft'} transform={'translate('+x+' '+y+') rotate('+(a+design.angle*.57)+') scale('+s+')'}/>)}
    <g transform="translate(332 318) scale(-.96 1.22)"><Rocks id={id} design={design}/></g>
    <g transform="translate(81 321) scale(.53 .56)"><Rocks id={id} design={design}/></g>
    <use href={'#'+id+'tuft'} transform="translate(310 317) rotate(-42) scale(.78)"/>
    <use href={'#'+id+'tuft'} transform="translate(113 302) rotate(207) scale(.61)"/>
    <path d="M61 344L138 339M97 351L186 348M282 345L380 339M372 329L426 326" stroke={blue} fill="none" strokeWidth="2.7"/>
  </g>;
}

function Lotus({id,design}: Layer) {
  const ink='url(#'+id+'ink)';
  return <g>
    <defs>
      <g id={id+'pad'} stroke={blue} strokeWidth="3">
        <path d="M-2 3L-41 -48Q-62 -55 -73 -46Q-88 -44 -90 -32Q-114 -37 -124 -17Q-163 -5 -132 16Q-128 31 -107 33Q-87 56 -53 48Q-33 66 2 58Q26 64 41 54Q74 62 104 35Q131 35 128 21Q160 3 135 -8Q140 -35 103 -32Q80 -58 51 -51Q24 -63 3 -54Z" fill={ink}/>
        <g fill="none" stroke={glaze} strokeWidth="2.6">
          <path d="M0 3Q-43 -24 -86 -30M-10 3Q-72 -14 -127 -9M-5 6Q-53 2 -109 26M-3 7Q-37 29 -52 46M-1 8L4 55M4 8L48 48M9 6L104 31M7 3Q86 -9 131 4M6 2Q52 -29 98 -31M4 2Q34 -42 49 -48M2 0L16 -45"/>
          <path d="M-54 -9L-85 2M-75 14L-99 14M49 -20L77 -17M72 23L84 33M41 -2L77 7M-17 18L-27 39" opacity=".7"/>
        </g>
        <path d="M-134 17Q-95 10 -82 34Q-53 29 -28 52Q-72 46 -79 44Q-107 44 -134 17M65 46Q91 21 124 18L101 34Z" fill={'url(#'+id+'white)'}/>
        <circle cx="48" cy="17" r="5" fill={glaze}/><circle cx="65" cy="14" r="3" fill={glaze}/>
      </g>
      <g id={id+'petal'}>
        <path d="M0 0C-12 -16 -55 -53 2 -121C4 -93 56 -54 0 0Z" fill={'url(#'+id+'white)'} stroke={blue} strokeWidth="3.3"/>
        <path d="M-4 -15Q-26 -55 -2 -99M0 -12Q-12 -38 -3 -71M6 -20Q19 -44 5 -81" fill="none" stroke={tint} strokeWidth="2.2"/>
      </g>
    </defs>
    <path d="M59 323Q173 318 245 325M236 311H398M84 335L144 334M183 342H300M312 331L384 329M109 352H215M25 310H99M337 308L438 308" fill="none" stroke={tint} strokeWidth="2.8"/>
    <g fill="none" stroke={deep}>
      <path d="M204 318Q239 274 199 170M282 308Q267 272 320 241M142 298Q148 255 97 242M259 314Q241 199 351 139" strokeWidth="5.6"/>
      <path d="M177 319Q174 279 152 242M225 323Q254 272 240 235" strokeWidth="3.4"/>
    </g>
    <g transform={'translate(353 144) rotate('+(11+design.angle)+') scale('+design.scale+')'}>
      <use href={'#'+id+'petal'} transform="scale(.71 .68)"/>
      <path d="M0 7Q-33 -12 -20 -47Q2 -17 0 7M0 7Q27 -9 23 -44Q-4 -17 0 7" stroke={blue} strokeWidth="2" fill={ink}/>
    </g>
    <use href={'#'+id+'pad'} transform="translate(332 233) rotate(-11) scale(.86 1.02)"/>
    <use href={'#'+id+'pad'} transform="translate(113 261) rotate(12) scale(.63 .62)"/>
    <g transform={'translate(198 188) rotate('+(design.angle-4)+')'}>
      {[-65,-44,-24,22,47,68,0].map((a,i)=>
        <use key={i} href={'#'+id+'petal'} transform={'rotate('+a+') scale(1 '+(i===6?1.13:1)+')'}/>)}
      <path d="M-43 -31Q-3 -58 40 -29Q8 9 -43 -31" fill={deep}/>
      {series(11).map(i=><circle key={i} r={i%2?3.1:2.4} cx={i*7-35} cy={-43+Math.abs(i-5)*2.4} fill={glaze} stroke={blue} strokeWidth="1.6"/>)}
      {[-105,98,-78,78,-54,46,-12].map((a,i)=>
        <use key={i} href={'#'+id+'petal'} transform={'translate(0 5) rotate('+a+') scale('+(i<4?.79:1.04)+' '+(i<4?.85:.64)+')'}/>)}
      <path d="M0 17Q-28 4 -46 8L-26 -4L-15 1L2 -24Q18 0 47 7Z" fill={ink} stroke={deep} strokeWidth="2"/>
    </g>
    <use href={'#'+id+'pad'} transform="translate(216 304) rotate(-3) scale(.72 .42)" opacity=".95"/>
    <g transform={'translate('+(308+design.offset)+' '+(61+design.lift)+') rotate('+(design.angle+18)+') scale(.81)'}>
      <path d="M-5 0Q-60 -34 -67 -18Q-64 -3 -5 1Q-62 -3 -58 12Q-42 20 -5 0M3 0Q60 -34 67 -18Q62 -6 3 0Q64 -3 60 12Q40 20 3 0" fill={'url(#'+id+'white)'} stroke={blue} strokeWidth="2.4"/>
      <path d="M0 -8L3 10L1 52L-3 8Z" stroke={deep} fill={deep} strokeWidth="2"/>
      <circle cy="-7" r="6.5" fill={deep}/>
    </g>
  </g>;
}

function Butterfly({id,design}: Layer) {
  return <g>
    <Blossoms id={id} design={design}/>
    <defs>
      <g id={id+'wing'} stroke={deep} strokeWidth="3.6" fill={'url(#'+id+'ink)'}>
        <path d="M0 0Q34 -66 115 -97Q174 -122 154 -79L143 -70Q149 -50 134 -45Q139 -26 117 -17Q119 -3 100 5L65 16L7 10Z"/>
        <path d="M5 7Q106 -9 99 21Q123 39 98 56Q100 73 80 77Q68 107 95 121Q70 128 59 86Q42 93 31 79Q14 76 12 54Z"/>
        <g fill={'url(#'+id+'white)'} strokeWidth="2.2">
          <path d="M12 -5Q51 -56 120 -84Q90 -53 12 -5M19 -3Q91 -43 120 -69L108 -51ZM25 2L111 -43L92 -21ZM42 3L99 -16L88 -5Z"/>
          <path d="M13 17Q41 27 58 68Q33 74 13 17M20 16Q63 19 77 43Q60 58 20 16M32 12L78 15L83 34Z"/>
        </g>
        <g fill={glaze} stroke="none">
          {[[145,-88,5],[133,-61,5],[120,-33,5],[106,-10,4],[91,22,4],[92,45,6],[76,64,6],[47,76,4]].map(([cx,cy,r],i)=>
            <circle key={i} cx={cx} cy={cy} r={r}/>)}
        </g>
      </g>
    </defs>
    <path d="M35 343Q143 347 235 264C290 218 355 301 437 220M169 302Q255 198 313 325M193 292Q263 309 275 347M141 321Q118 275 162 245M81 331L109 286" fill="none" stroke={deep} strokeWidth="5"/>
    {[[105,325,-92,1.06],[137,310,199,1.03],[194,292,65,1.14],[205,286,-66,.92],[259,289,25,.9],[313,269,39,1.03],
      [335,266,1,1.28],[339,251,-34,1.03],[127,320,43,.81],[92,294,210,.86],[253,315,48,.81],
      [384,246,38,.96],[161,309,68,.87]].map(([x,y,a,s],i)=>
      <use key={i} href={'#'+id+'leaf'} transform={'translate('+x+' '+y+') rotate('+(a+design.angle*.6)+') scale('+s+')'}/>)}
    {[[107,291,1.12],[283,273,1.41],[398,234,.82],[172,252,.73],[179,313,.74]].map(([x,y,s],i)=>
      <use key={i} href={'#'+id+'flower'} transform={'translate('+x+' '+y+') rotate('+(i*33+design.angle)+') scale('+s+')'}/>)}
    <use href={'#'+id+'bud'} transform="translate(304 312) rotate(135)"/>
    <use href={'#'+id+'bud'} transform="translate(416 219) rotate(37)"/>
    <g transform={'translate('+(231+design.offset)+' '+(140+design.lift*.55)+') rotate('+(-11+design.angle*.8)+') scale(.94 .8)'}>
      <use href={'#'+id+'wing'} transform="scale(-1 1)"/>
      <use href={'#'+id+'wing'} transform={'scale('+design.scale+' 1)'}/>
      <path d="M-9 -11Q-14 0 -4 45L0 88L5 58Q19 -5 8 -11ZM0 -8Q8 -44 39 -56Q13 -39 0 -8Q-19 -50 -43 -53Q-17 -48 0 -8Z" fill={deep} stroke={deep} strokeWidth="2.4"/>
      <circle cy="-15" r="10" fill={deep}/>
      <path d="M-5 3L6 5M-6 21L7 24M-5 38L6 41M-3 53L3 55" stroke={glaze} strokeWidth="2.4"/>
    </g>
  </g>;
}

function Crane({id,design}: Layer) {
  const soft='url(#'+id+'white)';
  return <g transform="translate(12 18) scale(.95)">
    <defs>
      <g id={id+'cloud'} fill="none" stroke={blue} strokeWidth="3.4">
        <path d="M-16 0Q15 0 37 -11C50 -38 76 -23 79 -11C88 -42 133 -51 136 -16Q160 -29 168 -8L221 -6Q183 -2 160 -4C143 -13 116 -1 91 0H-16Z" fill={soft}/>
        <path d="M48 -9Q65 -25 78 -9M98 -6Q116 -8 115 -20Q113 -32 103 -24Q97 -17 106 -16M117 6H185M31 8H77M65 16H98" strokeWidth="2.7"/>
      </g>
      <g id={id+'pinion'}>
        <path d="M0 2Q-38 -85 -131 -108L-197 -124Q-159 -67 -132 -35Q-92 1 0 2" fill={soft} stroke={deep} strokeWidth="3.5"/>
        {series(10).map(i=><g key={i} transform={'translate('+(-123+i*10)+' '+(-94+i*6.6)+') rotate('+(-i*6.2+35)+')'}>
          <path d="M5 4Q-37 16 -108 -8Q-58 -11 -4 -15Z" fill={i%3?deep:blue} stroke={deep} strokeWidth="2.6"/>
          <path d="M-105 -8Q-46 -2 1 -4" fill="none" stroke={glaze} strokeWidth="2.1"/>
        </g>)}
        <path d="M14 7Q-58 21 -96 -28L-82 -23L-123 -65L-111 -64L-162 -110Q-48 -113 14 -19Z" fill={soft} stroke={blue} strokeWidth="3"/>
        <path d="M-124 -94L-94 -71L-101 -82L-60 -49L-72 -73Q-38 -58 -13 -15M-85 -49L-55 -22M-41 -27L-60 -47"
          stroke={tint} strokeWidth="3" fill="none"/>
      </g>
    </defs>
    <g transform={'translate('+(51+design.offset)+' '+(129+design.lift)+') scale(.56)'} opacity={design.wash}>
      <use href={'#'+id+'cloud'}/>
    </g>
    <g transform={'translate('+(264+design.offset)+' 307) scale(.86)'} opacity=".77"><use href={'#'+id+'cloud'}/></g>
    <use href={'#'+id+'cloud'} transform="translate(133 344) scale(.6)" opacity=".48"/>
    <g transform={'rotate('+design.angle*.65+' 245 195)'}>
      <path d="M199 211L48 309L26 312L46 303L105 259L181 209M194 221L86 325L64 335L82 320L174 220Z" fill={deep}/>
      <path d="M47 306L30 322M49 308L43 326M85 323L80 341M87 322L94 342" stroke={deep} strokeWidth="3" fill="none"/>
      <use href={'#'+id+'pinion'} transform="translate(278 178) rotate(85) scale(.65 .79)"/>
      <path d="M169 209Q263 137 305 155C336 165 348 127 369 109Q383 97 396 105L405 111L386 124Q374 125 359 161Q346 206 303 207Q263 260 175 224Z"
        fill={soft} stroke={deep} strokeWidth="4"/>
      <path d="M278 202Q337 178 349 148T376 110Q381 102 393 107L405 113L392 122Q374 124 357 161Q338 211 278 202Z" fill={deep}/>
      <path d="M400 108L460 111L399 118Z" fill={blue} stroke={deep} strokeWidth="2.7"/>
      <path d="M372 108Q385 99 398 111L377 116M361 129Q367 117 378 116" fill={glaze}/>
      <circle cx="391" cy="113" r="4.7" fill={glaze}/><circle cx="392" cy="113" r="2.6" fill={deep}/>
      <path d="M197 190Q155 194 118 240L157 228L131 248Q184 239 216 221Z" fill={deep}/>
      <path d="M142 230L183 208M158 236L201 214" stroke={glaze} strokeWidth="2.4"/>
      <use href={'#'+id+'pinion'} transform={'translate(270 191) rotate('+(-3+design.angle*.55)+') scale(1.04 1)'}/>
      <path d="M264 182Q228 175 171 220Q224 245 265 215L292 185Z" fill={'url(#'+id+'white)'}/>
      <path d="M185 213L208 202L197 216L234 199M233 217L251 204M198 223L216 212" stroke={tint} strokeWidth="2.4" fill="none"/>
    </g>
  </g>;
}

function Koi({id,design}: Layer) {
  const ink='url(#'+id+'ink)', fin='url(#'+id+'white)';
  return <g>
    <defs>
      <g id={id+'reed'} fill={ink}>
        <path d="M0 0Q75 -30 44 -133Q96 -39 0 0M35 -27Q86 -30 111 -85Q107 -24 35 -27M15 -8Q80 -20 121 20Q88 2 15 -8M0 2Q54 -47 1 -84Q64 -63 0 2"/>
        <path d="M14 -5Q88 -54 47 -123M18 -8Q82 -29 108 -76M24 -9Q80 -10 105 10" stroke={glaze} fill="none" strokeWidth="2"/>
      </g>
      <path id={id+'scale'} d="M0 -10C-20 -13 -21 15 0 10Q-10 0 0 -10Z" stroke={glaze} fill={blue} strokeWidth="2.2"/>
      <g id={id+'bubble'} stroke={tint} fill={glaze} strokeWidth="2.2">
        <circle r="10"/><path d="M7 0Q7 8 -2 7Q3 4 7 0Z" fill={tint}/>
      </g>
    </defs>
    <g transform={'translate('+(307+design.offset)+' 304) scale('+design.scale+')'} opacity={design.wash+.18}>
      <use href={'#'+id+'reed'}/>
      <use href={'#'+id+'reed'} transform="translate(-3 0) rotate(38) scale(.67)"/>
    </g>
    <path d="M178 326Q369 340 437 308M167 335L268 343M326 342L410 332M56 111Q88 92 142 93M80 115Q125 99 158 104" stroke={tint} strokeWidth="2.6" fill="none"/>
    <g transform={'translate('+(391+design.offset)+' '+(71+design.lift)+')'}>
      <use href={'#'+id+'bubble'} transform="translate(0 0) scale(.8)"/>
      <use href={'#'+id+'bubble'} transform="translate(38 -22) scale(.53)"/>
      <use href={'#'+id+'bubble'} transform="translate(35 14) scale(1.24)"/>
    </g>
    <g transform={'rotate('+design.angle*.68+' 226 202)'}>
      <path d="M161 243Q140 162 87 174L24 146Q61 217 108 227L41 237Q65 277 162 268Z" fill={fin} stroke={blue} strokeWidth="4"/>
      <path d="M145 245Q123 187 83 185L44 164Q74 192 94 193L132 234L86 211L126 237L80 231L143 255L64 245L127 261" fill="none" stroke={blue} strokeWidth="3.5"/>
      <path d="M142 240Q178 213 195 127L181 91Q240 116 273 79L303 102L219 226L183 286Z" stroke={deep} strokeWidth="3.5" fill={ink}/>
      <path d="M162 232L202 168L197 116M191 206L215 155L219 119M231 148L244 109M258 130L269 100" fill="none" stroke={glaze} strokeWidth="2.6"/>
      <path d="M125 228Q198 259 221 157C242 80 309 62 363 85Q417 101 384 153Q351 216 307 229C251 250 221 335 134 265Z" fill={fin} stroke={deep} strokeWidth="4.7"/>
      <path d="M141 242Q216 264 228 164Q251 96 315 88L319 140Q273 182 262 214Q217 274 141 256Z" fill={ink}/>
      <g transform="translate(230 198) rotate(-55)">
        {series(6).map(j=>
          <g key={j} transform={'translate('+(j%2?8:0)+' '+((j-3)*17)+')'}>
            {series([3,5,7,7,6,4][j]).map(i=><use key={i} href={'#'+id+'scale'} transform={'translate('+(i*17+[40,21,-12,-26,-3,22][j])+' 0)'}/>)}
          </g>)}
      </g>
      <path d="M293 97Q253 123 295 176Q311 207 350 185L378 166Q419 111 365 86Q326 76 293 97Z" stroke={blue} strokeWidth="3.4" fill={fin}/>
      <path d="M289 109Q299 92 343 86L371 96L343 105L318 126Q302 130 293 143Z" fill={blue}/>
      <path d="M288 124Q274 183 339 177M307 146Q320 166 351 158M381 135Q386 121 397 126M380 142L392 137" stroke={deep} strokeWidth="3.2" fill="none"/>
      <circle cx="352" cy="121" r="16" stroke={deep} strokeWidth="3.2" fill={glaze}/>
      <circle cx="354" cy="119" r="10" fill={deep}/><circle cx="357" cy="116" r="3.8" fill={glaze}/>
      <path d="M391 128Q432 121 423 150T442 162M385 141C402 167 367 198 407 200Q421 201 417 190" fill="none" stroke={blue} strokeWidth="3.1"/>
      <path d="M298 189Q332 194 326 224Q322 255 274 266Q260 232 298 189Z" fill={ink} stroke={deep} strokeWidth="3"/>
      <path d="M298 196Q279 228 279 251M305 197Q302 230 289 250M312 204Q317 218 303 243" fill="none" stroke={glaze} strokeWidth="2.8"/>
      <path d="M222 249Q254 263 231 308L184 312Q204 294 222 249Z" fill={ink} stroke={deep} strokeWidth="3"/>
      <path d="M223 260L199 302M230 267L217 301M233 279L225 299" fill="none" stroke={glaze} strokeWidth="2"/>
    </g>
  </g>;
}
