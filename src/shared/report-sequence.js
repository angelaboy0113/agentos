// A private marker keeps user JSON, including an object with "length", from
// being interpreted as a lazy array. The canonical digest still sees an array.
export const sequenceTag=Symbol('report-sequence');
export const isSequence=v=>v?.[sequenceTag]===true;
export function sequence(length,iterator){
 return {[sequenceTag]:true,length,[Symbol.iterator]:iterator,
  *entries(){let pos=0;for(const row of this)yield [pos++,row];},
  slice(start=0,end=this.length){const out=[];if(end<=start)return out;let i=0;for(const row of this){if(i>=start)out.push(row);if(++i>=end)break;}return out;},
  some(fn){for(const [i,row] of this.entries())if(fn(row,i))return true;return false;}
 };
}
