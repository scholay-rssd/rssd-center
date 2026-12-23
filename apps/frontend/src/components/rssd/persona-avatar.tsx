'use client';
// Persona pictures. The owner supplies them on the persona library page; the Center keeps them beside the
// library, not in it, and every page that names a persona can draw one. A persona without a picture gets
// the letter tile.
import React,{useCallback,useEffect,useState} from 'react';
import {LetterTile} from './view/center/preview/PreviewIcons';
import './cards-personas.css';

type Api=(path:string,method?:string,data?:unknown)=>Promise<any>;
/** The side, in pixels, a picture is scaled to before it is sent. The pages draw it at 16 to 40. */
export const AVATAR_SIDE=256;
/** What the Center accepts, in bytes of picture. */
export const AVATAR_BYTES=64*1024;

/** The pictures of this Center's personas by persona id. Empty until read, and when they cannot be read. */
export function usePersonaAvatars(api:Api){
  const [avatars,setAvatars]=useState<Map<string,string>>(new Map());
  const reload=useCallback(()=>api('/mounts/personas/avatars').then((result:any)=>setAvatars(new Map((result?.avatars||[]).map((row:any)=>[row.id,row.dataUrl])))).catch(()=>setAvatars(new Map())),[api]);
  useEffect(()=>{void reload();},[reload]);
  return {avatars,reload};
}

/** A persona's mark: its picture, or the first letter of its name. */
export function PersonaMark({id,name,size=36,avatars}:{id:string;name:string;size?:number;avatars?:Map<string,string>}){
  const picture=avatars?.get(id);
  return picture?<img className="pv-avatar" src={picture} alt="" aria-hidden="true" width={size} height={size} style={{width:size,height:size}}/>:<LetterTile name={name} size={size}/>;
}

const readDataUrl=(file:Blob)=>new Promise<string>((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result));reader.onerror=()=>reject(reader.error);reader.readAsDataURL(file);});
const bytesOf=(dataUrl:string)=>Math.floor((dataUrl.length-dataUrl.indexOf(',')-1)*3/4);

/**
 * A chosen picture as the data URL the Center takes: cut to a centred square and scaled to AVATAR_SIDE as
 * WebP where the browser can draw it, else the file as it is. Refuses what would still be too large.
 */
export async function avatarDataUrl(file:File){
  if(!/^image\/(png|jpeg|webp)$/.test(file.type))throw Error('请选择 PNG、JPEG 或 WebP 图片。');
  const original=await readDataUrl(file);let result=original;
  try{
    // Ask for the drawing surface first: where there is none the picture would never finish loading either.
    const canvas=document.createElement('canvas'),context=canvas.getContext('2d');
    if(context){
      const image=await new Promise<HTMLImageElement>((resolve,reject)=>{const el=new Image();el.onload=()=>resolve(el);el.onerror=()=>reject(Error('image'));setTimeout(()=>reject(Error('image')),5000);el.src=original;});
      const side=Math.min(image.naturalWidth,image.naturalHeight);
      if(side>0){
        canvas.width=canvas.height=Math.min(AVATAR_SIDE,side);
        context.drawImage(image,(image.naturalWidth-side)/2,(image.naturalHeight-side)/2,side,side,0,0,canvas.width,canvas.height);
        const scaled=canvas.toDataURL('image/webp',0.86);
        if(scaled.startsWith('data:image/webp;base64,')&&bytesOf(scaled)<bytesOf(original))result=scaled;
      }
    }
  }catch{/* The browser cannot draw it: send the file as it is. */}
  if(bytesOf(result)>AVATAR_BYTES)throw Error('图片太大。请换一张不超过 '+AVATAR_BYTES/1024+' KB 的方形小图。');
  return result;
}
