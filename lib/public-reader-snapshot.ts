import type {Pool} from 'pg';
import {pool} from './db';

export type ReaderDb=Pick<Pool,'query'>;

// Source/version selection, semantic approval and the translated display must all have coexisted.
// A fresh page opens a fresh snapshot; nothing holds this connection across user navigation.
export async function publicReaderSnapshot<T>(read:(db:ReaderDb)=>Promise<T>):Promise<T>{
 const client=await pool().connect();
 let discard=false;
 try{
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const value=await read(client);
  await client.query('COMMIT');
  return value;
 }catch(error){
  try{await client.query('ROLLBACK');}catch{discard=true;}
  throw error;
 }finally{client.release(discard);}
}
