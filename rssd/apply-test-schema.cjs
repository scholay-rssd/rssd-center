'use strict';
// CI runs this once before the database tests. Each test file applies schema.sql itself, and files run side by
// side: two that create the same new table at the same moment fail with a duplicate pg_type key. With the schema
// already in place every CREATE ... IF NOT EXISTS is a no-op, so the files cannot race.
const fs=require('node:fs'),path=require('node:path'),{Client}=require('pg');
async function main(){
 const config=process.env.RSSD_TEST_DATABASE_URL_FILE?JSON.parse(fs.readFileSync(process.env.RSSD_TEST_DATABASE_URL_FILE,'utf8')):{connectionString:process.env.RSSD_TEST_DATABASE_URL};
 if(!/^rssd_.*test/.test(config.database||new URL(config.connectionString).pathname.slice(1)))throw Error('A dedicated rssd_*test database is required');
 const client=new Client(config);await client.connect();
 try{for(const sql of fs.readFileSync(path.join(__dirname,'schema.sql'),'utf8').split(';').filter(statement=>statement.trim()))await client.query(sql);}
 finally{await client.end();}
}
main().catch(error=>{console.error('Test schema could not be applied: '+error.message);process.exitCode=1;});
