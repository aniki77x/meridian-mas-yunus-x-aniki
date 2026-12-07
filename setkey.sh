#!/bin/bash
cd ~/agentai/agentai || exit 1
cp .env .env.bak.$(date +%s)
read -rsp "Paste private key baru (tidak tampil): " K; echo
export K
node --input-type=module -e 'import {Keypair} from "@solana/web3.js"; import bs58 from "bs58"; try{const kp=Keypair.fromSecretKey(bs58.decode(process.env.K.trim()));console.log("Alamat wallet baru:",kp.publicKey.toBase58())}catch(e){console.log("GAGAL: key tidak valid");process.exit(1)}' || exit 1
python3 - <<'PY'
import os,re
k=os.environ['K'].strip();s=open('.env').read()
s2=re.sub(r'(?m)^WALLET_PRIVATE_KEY=.*$',lambda m:'WALLET_PRIVATE_KEY='+k,s)
open('.env','w').write(s2);print('OK .env diperbarui')
PY
chmod 600 .env
