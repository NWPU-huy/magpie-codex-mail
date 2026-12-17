import {Database} from 'bun:sqlite'
import {join} from 'node:path'
import {mkdirSync} from 'node:fs'

export class Store {
  constructor(dir){
    mkdirSync(dir,{recursive:true})
    this.db=new Database(join(dir,'mail.sqlite'),{create:true})
    this.db.exec('PRAGMA busy_timeout=3000; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS queue(id INTEGER PRIMARY KEY, value TEXT NOT NULL)')
  }
  load(){
    const data=this.db.query('SELECT value FROM queue WHERE id=1').get()
    return data?JSON.parse(data.value):{enabled:true,attachments:true,replies:true,watch:{},items:[]}
  }
  save(s){this.db.query('INSERT OR REPLACE INTO queue VALUES (1,?)').run(JSON.stringify(s))}
  close(){this.db.close()}
}
