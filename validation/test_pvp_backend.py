import sqlite3
import sys
import threading
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from pvp_stats import PvpStats, SCHEMA

class PvpBackendTests(unittest.TestCase):
    def setUp(self):
        self.db=sqlite3.connect(':memory:')
        self.db.row_factory=sqlite3.Row
        self.api=PvpStats(self.db, threading.RLock(), type('Accounts',(),{'authenticate':lambda _,p: 'install' if p.get('token')=='ok' else None})())

    def payload(self, name='One', gs=5000):
        return {'token':'ok','server':'catquest','realm':'Realm','character':{'name':name},
            'stats':{'gear_score':gs,'lifetime_kills':20,'weekly_honor':100}}

    def test_unknown_score_preserves_known_and_ties_match_rank(self):
        self.api.report(self.payload())
        status, answer=self.api.report(self.payload(gs=0))
        self.assertEqual((status, answer['profile']['stats']['gear_score']), (200,5000))
        self.api.report(self.payload('Two'))
        status,answer=self.api.query(self.payload())
        self.assertEqual(answer['profile']['rank']['gear_score'],1)
        self.assertEqual([r['rank'] for r in answer['profile']['top']['gear_score']],[1,1])
        _,answer=self.api.report(self.payload('Unknown',0))
        self.assertNotIn('gear_score',answer['profile']['rank'])
        self.assertEqual(len(answer['profile']['top']['gear_score']),2)

    def test_observations_auth_and_realm_isolation(self):
        payload=self.payload()
        payload['observations']=[{'name':'Жрец','guild':'','class':'PRIEST','gear_score':4500,'max_health':20000}]
        self.assertEqual(self.api.report(payload)[0],200)
        row=self.db.execute('SELECT * FROM pvp_observations').fetchone()
        self.assertEqual((row['player_name'],row['guild_name']),('Жрец',''))
        payload['token']='wrong';self.assertEqual(self.api.report(payload)[0],403)
        other=self.payload('Other');other['realm']='Elsewhere'
        _,answer=self.api.report(other)
        self.assertEqual(answer['profile']['usage']['realm_players'],1)
        self.assertEqual(answer['profile']['usage']['server_players'],2)

    def test_strength_deduplicates_observations_and_excludes_self(self):
        def report(name,gs,level,realm='Realm'):
            payload=self.payload(name,gs)
            payload['realm']=realm
            if level is not None:payload['stats']['level']=level
            return self.api.report(payload)
        report('Low',3000,80)
        report('Equal',5000,80)
        report('High',6000,80)
        report('Small',1000,70,'Elsewhere')
        payload=self.payload()
        payload['stats']['level']=80
        payload['observations']=[
            {'name':'Observed','gear_score':7000,'max_health':10000,'level':80},
            {'name':'NoLevel','gear_score':3500,'max_health':10000},
            {'name':'One','gear_score':5000,'max_health':10000,'level':80},
            {'name':'Low','gear_score':3000,'max_health':10000,'level':80},
        ]
        self.api.report(payload)
        _,answer=self.api.report(payload) # duplicate upload must not inflate cohort
        strength=answer['profile']['strength']
        self.assertEqual((strength['server_percent'],strength['server_total']),(50,6))
        self.assertEqual((strength['level_percent'],strength['level_total']),(25,4))
        payload['compare']={'name':'Observed','realm':'Realm','gear_score':7000,'level':80}
        _,answer=self.api.query(payload)
        target=answer['profile']['comparison']['strength']
        self.assertEqual((target['server_percent'],target['server_total']),(100,6))
        self.assertEqual((target['level_percent'],target['level_total']),(100,4))
        payload['compare']={'name':'NotInDatabase','realm':'Realm','gear_score':3000,'level':19}
        _,answer=self.api.query(payload)
        target=answer['profile']['comparison']['strength']
        self.assertEqual(target['server_total'],7)
        self.assertEqual(target['server_percent'],14) # only GS 1000 is strictly lower
        self.assertIsNone(target['level_percent'])
        self.assertEqual(target['level_total'],0)
        payload['stats'].update(gear_score=9000,level=81)
        _,answer=self.api.query(payload)
        self.assertEqual(answer['profile']['strength']['server_percent'],100)
        self.assertIsNone(answer['profile']['strength']['level_percent'])

    def test_empty_and_legacy_level_migration(self):
        old=sqlite3.connect(':memory:')
        old.row_factory=sqlite3.Row
        old.executescript(SCHEMA.replace('    level INTEGER,\n',''))
        api=PvpStats(old,threading.RLock(),self.api.accounts)
        payload=self.payload()
        _,answer=api.report(payload)
        self.assertIsNone(answer['profile']['strength']['server_percent'])
        self.assertIsNone(answer['profile']['strength']['level_percent'])
        self.assertIn('level',[r[1] for r in old.execute('PRAGMA table_info(pvp_profiles)')])
        self.assertIn('level',[r[1] for r in old.execute('PRAGMA table_info(pvp_observations)')])

    def test_scanned_players_join_gs_top_and_latest_observation_wins(self):
        payload = self.payload()
        payload['observations'] = [{'name':'Scanned','class':'MAGE','gear_score':6000,'max_health':20000}]
        _, answer = self.api.report(payload)
        self.assertEqual(answer['profile']['top']['gear_score'][0]['name'], 'Scanned')
        self.assertEqual(answer['profile']['rank']['gear_score'], 2)
        self.assertEqual(answer['profile']['usage']['gear_score_players'], 2)
        payload['observations'][0]['gear_score'] = 4000
        _, answer = self.api.report(payload)
        self.assertEqual([r['name'] for r in answer['profile']['top']['gear_score']], ['One','Scanned'])
        self.assertEqual(answer['profile']['rank']['gear_score'], 1)

    def test_addon_owned_file_packet_keeps_identity_and_scan_metadata(self):
        packet = ('pvp2\t1:12345\tcatquest\tRealm\tOne\t0x0000000000000001\tHorde\tHuman\tMAGE\t5000\t20000\t20\t100\t0\t80\t\t\t0\t0\t'
                  'Scanned,Guild,Alliance,Orc,PALADIN,4500,18000,80,100,500,600,Recount,12345,1:100/16:200')
        status, answer = self.api.handle({'mode':'file','token':'ok','packet':packet})
        self.assertEqual(status, 200)
        self.assertEqual(answer['profile']['character'], {'faction':'Horde','race':'Human','class':'MAGE'})
        row = self.db.execute('SELECT faction,race,class_name,dps_min,dps_max,dps_source,equipment FROM pvp_observations').fetchone()
        self.assertEqual(tuple(row), ('Alliance','Orc','PALADIN',500,600,'Recount','1:100/16:200'))

    def test_battleground_scoreboard_is_kept_and_file_wire_is_accepted(self):
        payload = self.payload()
        payload['battleground_scores'] = [{
            'match_id': 'alterac:123', 'map': 'Альтеракская долина', 'name': 'Scanned',
            'faction': 'Horde', 'race': 'Orc', 'class': 'WARRIOR',
            'killing_blows': 7, 'honor_kills': 11, 'deaths': 3,
            'honor_gained': 250, 'damage_done': 120000, 'healing_done': 0,
        }]
        self.assertEqual(self.api.report(payload)[0], 200)
        row = self.db.execute('SELECT match_id,map_name,player_name,killing_blows,honor_gained FROM pvp_battleground_scores').fetchone()
        self.assertEqual(tuple(row), ('alterac:123','Альтеракская долина','Scanned',7,250))

        packet = ('pvp2\t2:12346\tcatquest\tRealm\tOne\t0x0000000000000001\tHorde\tHuman\tMAGE\t5000\t20000\t20\t100\t0\t80\t\t\t0\t0\t\t\t'
                  'alterac:456~Alterac Valley~Scanned,8,12,2,300,Horde,Orc,WARRIOR,130000,0,12346')
        self.assertEqual(self.api.handle({'mode':'file','token':'ok','packet':packet})[0], 200)
        wire = self.db.execute('SELECT match_id,player_name,killing_blows,honor_gained FROM pvp_battleground_scores WHERE match_id=?', ('alterac:456',)).fetchone()
        self.assertEqual(tuple(wire), ('alterac:456','Scanned',8,300))

if __name__=='__main__':unittest.main()
