"""Disposable Reticulum-to-XBT Knots regtest integration probe."""
import hashlib, json, os, socket, subprocess, sys, tempfile, time
from pathlib import Path
import RNS
from embit import ec, script, transaction as tr
from embit.networks import NETWORKS

BIN = Path(os.environ['XBT_KNOTS_BIN_DIR']).resolve()
APP = 'redwallet'
ROUTE = '/regtest/broadcast'
def port():
    with socket.socket() as s:
        s.bind(('127.0.0.1',0))
        return s.getsockname()[1]
def wait(predicate, seconds=30):
    deadline=time.monotonic()+seconds
    while time.monotonic()<deadline:
        if predicate(): return
        time.sleep(.12)
    raise TimeoutError('timed out: '+str(predicate))
def rpc(method,*args):
    out=subprocess.check_output([str(BIN/'bitcoin-cli'),'-regtest','-rpcwait','-rpcwaittimeout=15','-datadir='+str(Path('node').resolve()),'-rpcconnect=127.0.0.1','-rpcport='+Path('port').read_text(),method,*map(str,args)],text=True,timeout=30)
    return out.strip()
def start_rns(role):
    RNS.Reticulum(configdir=str(Path(role).resolve()),loglevel=RNS.LOG_ERROR)
def server():
    start_rns('rx')
    identity=RNS.Identity()
    dest=RNS.Destination(identity,RNS.Destination.IN,RNS.Destination.SINGLE,APP,'integration')
    def handle(path,data,request_id,link_id,remote_identity,requested_at):
        if not isinstance(data,bytes) or not 60 <= len(data) <= 100000: return {'status':'invalid'}
        digest=hashlib.sha256(data).hexdigest()
        try:
            result=rpc('sendrawtransaction',data.hex())
        except subprocess.SubprocessError:
            return {'status':'rejected','sha256':digest}
        return {'status':'accepted','txid':result,'sha256':digest}
    dest.register_request_handler(ROUTE,handle,allow=RNS.Destination.ALLOW_LIST,allowed_list=[Path('client-id').read_bytes()])
    Path('peer-public').write_bytes(identity.get_public_key())
    while True: time.sleep(1)
def config(role,meshport):
    kind,host,number=('TCPServerInterface','listen_ip','listen_port') if role=='rx' else ('TCPClientInterface','target_host','target_port')
    Path(role).mkdir()
    Path(role,'config').write_text(f'[reticulum]\nshare_instance = No\nenable_transport = No\n[interfaces]\n[[loopback]]\ntype = {kind}\nenabled = Yes\noutgoing = Yes\n{host} = 127.0.0.1\n{number} = {meshport}\n')
def probe():
    meshport=port(); config('rx',meshport); config('tx',meshport)
    Path('node').mkdir();Path('port').write_text(str(port()))
    node=subprocess.Popen([str(BIN/'bitcoind'),'-regtest','-datadir='+str(Path('node').resolve()),'-server','-disablewallet','-listen=0','-connect=0','-dnsseed=0','-discover=0','-rpcbind=127.0.0.1','-rpcallowip=127.0.0.1','-rpcport='+Path('port').read_text(),'-testactivationheight=blake2b@150','-blake2b_headline=RedWallet-public-regtest-only','-printtoconsole=0'])
    rx=None
    try:
        wait(lambda:Path('node/regtest/.cookie').exists())
        assert json.loads(rpc('getblockchaininfo'))['chain'] == 'regtest'
        key=ec.PrivateKey(os.urandom(32));pub=key.get_public_key();spk=script.p2wpkh(pub)
        addr=spk.address(NETWORKS['regtest'])
        blocks=json.loads(rpc('generatetoaddress',150,addr))
        assert len(rpc('getblockheader',blocks[-1],'false'))==328
        coinbase=json.loads(rpc('getblock',blocks[0],2))['tx'][0]
        output=next(o for o in coinbase['vout'] if o['scriptPubKey']['hex']==spk.data.hex())
        value=round(output['value']*100000000)
        tx=tr.Transaction(vin=[tr.TransactionInput(bytes.fromhex(coinbase['txid']),output['n'])],vout=[tr.TransactionOutput(value-2000,spk)])
        digest=tx.sighash_segwit(0,script.p2pkh(pub),value)
        tx.vin[0].witness=tr.Witness([key.sign(digest).serialize()+b'\x01',pub.sec()])
        raw=tx.serialize()
        sender=RNS.Identity();Path('client-id').write_bytes(sender.hash)
        rx=subprocess.Popen([sys.executable,__file__,'rx'])
        wait(lambda:Path('peer-public').exists())
        start_rns('tx')
        peer=RNS.Identity(create_keys=False);peer.load_public_key(Path('peer-public').read_bytes())
        dest=RNS.Destination(peer,RNS.Destination.OUT,RNS.Destination.SINGLE,APP,'integration')
        wait(lambda:any(getattr(i,'online',False) for i in RNS.Transport.interfaces),60)
        link=RNS.Link(dest);wait(lambda:link.status==RNS.Link.ACTIVE)
        link.identify(sender)
        results=[]
        def submit(data):
            req=link.request(ROUTE,data=data,response_callback=lambda r:results.append(r.response),timeout=12)
            assert req
            wait(lambda:bool(results),15)
            return results.pop()
        bad=submit(bytes(80));assert bad['status']=='rejected'
        ok=submit(raw);assert ok=={'status':'accepted','txid':tx.txid().hex(),'sha256':hashlib.sha256(raw).hexdigest()},ok
        assert ok['txid'] in json.loads(rpc('getrawmempool'))
        block=json.loads(rpc('generatetoaddress',1,addr))[0]
        assert ok['txid'] in json.loads(rpc('getblock',block))['tx']
        print(json.dumps(dict(test='Reticulum loopback to isolated BLAKE2b regtest',receipt=ok,rejected_invalid=bad['status'],confirmations=1,bytes=len(raw))),flush=True)
    finally:
        if rx: rx.terminate();rx.wait(timeout=5)
        node.terminate();node.wait(timeout=20)
if __name__=='__main__':
    if sys.argv[1:]==['rx']: server()
    else:
        with tempfile.TemporaryDirectory(prefix='rw-reticulum-') as d:
            os.chdir(d);probe()
