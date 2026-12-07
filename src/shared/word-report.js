import {readReportFigure} from './report-figures.js';

const colors={ink:'243133', muted:'536367', accent:'A82723', dark:'33484B', tint:'F1F5F4', line:'D4DCDA'};
const requireText=value=>{
 if(typeof value!=='string')throw new Error('报告文字必须为字符串');
 return value;
};

export async function renderWordReport(spec,readFigure){
 if(!Array.isArray(spec.sections)||!spec.sections.length)throw new Error('DOCX需要sections');
 const {Document,Packer,Paragraph,TextRun,Table,TableRow,TableCell,WidthType,ImageRun,Footer,AlignmentType,PageNumber,BorderStyle}=await import('docx');
 const paragraphs=(values=[])=>values.map(value=>new Paragraph(requireText(value)));
 const caption=value=>new Paragraph({style:'ReportCaption',text:requireText(value)});
 const line={style:BorderStyle.SINGLE,size:4,color:colors.line};
 const borders={top:line,bottom:line,left:line,right:line,insideHorizontal:line,insideVertical:line};
 const table=rows=>new Table({
  borders,width:{size:100,type:WidthType.PERCENTAGE},
  rows:rows.map((row,index)=>new TableRow({cantSplit:true,tableHeader:index===0,children:row.map(value=>new TableCell({
   margins:{top:95,bottom:95,left:110,right:110},
   shading:{fill:index===0?colors.dark:index%2?colors.tint:'FFFFFF'},
   children:[new Paragraph({keepNext:index<rows.length-1&&(rows.length<=4||index===0),spacing:{after:0},children:[new TextRun({text:requireText(value),
    bold:index===0,color:index===0?'FFFFFF':colors.ink})]})]
  }))}))
 });
 const flowStep=(step,index)=>new Table({
  borders,width:{size:100,type:WidthType.PERCENTAGE},columnWidths:[3500,5600],
  rows:[new TableRow({cantSplit:true,children:[
   new TableCell({width:{size:3500,type:WidthType.DXA},shading:{fill:colors.dark},
    margins:{top:115,bottom:115,left:140,right:140},children:[new Paragraph({spacing:{after:0},children:[
     new TextRun({text:(index+1)+'  '+requireText(step.label),bold:true,color:'FFFFFF'})
    ]})]}),
   new TableCell({width:{size:5600,type:WidthType.DXA},shading:{fill:colors.tint},
    margins:{top:115,bottom:115,left:140,right:140},children:paragraphs([requireText(step.next)])})
  ]})]
 });
 const children=[];
 if(spec.title)children.push(new Paragraph({heading:'Title',text:requireText(spec.title)}));
 if(spec.subtitle)children.push(new Paragraph({style:'ReportCaption',text:requireText(spec.subtitle)}));
 for(const section of spec.sections){
  children.push(new Paragraph({text:requireText(section.title),heading:'Heading1'}));
  if(section.blocks!==undefined){
   if(!Array.isArray(section.blocks)||section.paragraphs!==undefined||section.tables!==undefined)
    throw new Error('报告的blocks不能与同一章节的paragraphs或tables混用');
   for(const block of section.blocks){
    if(block.type==='text')children.push(...paragraphs([block.text]));
    else if(block.type==='table')children.push(table(block.rows));
    else if(block.type==='screenshot'){
     const description=requireText(block.caption);
     if(!description.trim())throw new Error('报告截图需要说明实际页面及其对应操作');
     const data=await readFigure(block.ref);
     const width=data.readUInt32BE(16),height=data.readUInt32BE(20);
     if(!width||!height)throw new Error('报告截图尺寸无效');
     const scale=Math.min(1,610/width,585/height);
     children.push(new Paragraph({keepNext:true,children:[new ImageRun({type:'png',data,
      transformation:{width:Math.round(width*scale),height:Math.round(height*scale)},
      altText:{name:'报告截图',title:description,description}})]}),caption(description));
    }else if(block.type==='flow'){
     if(!Array.isArray(block.steps)||block.steps.length<2)throw new Error('流程至少需要两个步骤');
     for(const [index,step] of block.steps.entries()){
      if(index)children.push(new Paragraph({text:'↓',alignment:AlignmentType.LEFT,indent:{left:340},keepNext:true,
       spacing:{before:35,after:35},color:colors.accent}));
      children.push(flowStep(step,index));
     }
     children.push(caption(block.caption));
    }else throw new Error('未知的报告块类型');
   }
  }else{
   children.push(...paragraphs(section.paragraphs));
   for(const rows of section.tables??[])children.push(table(rows));
  }
 }
 const styles={default:{
  document:{run:{font:{ascii:'Arial',hAnsi:'Arial',eastAsia:'Microsoft YaHei'},size:22,color:colors.ink},paragraph:{spacing:{after:125,line:285}}},
  title:{run:{bold:true,size:50,color:colors.ink},paragraph:{keepNext:true,spacing:{after:220}}},
  heading1:{run:{bold:true,size:30,color:colors.accent},paragraph:{keepNext:true,spacing:{before:255,after:125}}}
 },paragraphStyles:[{id:'ReportCaption',name:'Report caption',basedOn:'Normal',
  run:{size:19,color:colors.muted},paragraph:{spacing:{after:170}}}]};
 const footer=new Footer({children:[new Paragraph({alignment:AlignmentType.RIGHT,children:[
  new TextRun({color:colors.muted,size:18,children:[PageNumber.CURRENT]})
 ]})]});
 return Packer.toBuffer(new Document({styles,sections:[{properties:{page:{margin:{top:1100,bottom:1050,left:1440,right:1440}}},footers:{default:footer},children}]}));
}

export async function resolveReportImageLinks(content,dataDir,job){
 const pattern=/\bsrc\s*=\s*(["'])report-screenshot:([a-f0-9-]+)\1/gi;
 let result='',start=0;
 for(const match of content.matchAll(pattern)){
  const data=await readReportFigure(dataDir,job,match[2]);
  result+=content.slice(start,match.index)+'src="data:image/png;base64,'+data.toString('base64')+'"';
  start=match.index+match[0].length;
 }
 return result+content.slice(start);
}
