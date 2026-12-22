"""Production JS/ucode conflict parity and suffix work bounds."""
import json
import random
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

APP = Path(__file__).resolve().parents[1]


def frontend_conflict_source(source):
    start = 'function domainSuffixes' if 'function domainSuffixes' in source else 'function domainSuffixOverlap'
    return source[source.index(start):source.index('const callCurrentNode')]


def native_conflict_source():
    source = (APP / 'root/etc/homeproxy/scripts/homeproxy.uc').read_text()
    start = source.index('export function splitDomainList')
    return source[start:source.index('export function resolveLanPolicy')].replace('export function', 'function')


def pairwise(groups):
    previous = []
    for group in groups:
        current = [dict(group=group['id'], type=kind, value=value)
                   for kind, key in [('suffix', 'suffixes'), ('keyword', 'keywords')] for value in group[key]]
        for left in current:
            for right in previous:
                if left['group'] == right['group']:
                    continue
                a, b = left['value'], right['value']
                if left['type'] == right['type'] == 'suffix':
                    hit = ('.' + a).endswith('.' + b) or ('.' + b).endswith('.' + a)
                else:
                    hit = (left['type'] == 'keyword' and a in b) or (right['type'] == 'keyword' and b in a)
                if hit:
                    return dict(left=left, right=right)
        previous.extend(current)


class DomainConflictCost(unittest.TestCase):
    def test_single_group_does_not_visit_entry_pairs(self):
        source = (APP / 'htdocs/luci-static/resources/view/homeproxy/client.js').read_text()
        functions = frontend_conflict_source(source)
        script = functions + '''
let reads=0;
const group={get id(){reads++; return 'only';},suffixes:Array.from({length:4000},(_,i)=>'host'+i+'.example.com'),keywords:[]};
if(findDomainListConflict([group])!==null) throw Error('false conflict');
if(reads>10000) throw Error('same-group work remains quadratic: '+reads);
console.log(JSON.stringify({idReads:reads}));
'''
        result = subprocess.run(['node', '-e', script], capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_large_disjoint_suffix_lists_avoid_pairwise_checks(self):
        source = (APP / 'htdocs/luci-static/resources/view/homeproxy/client.js').read_text()
        script = frontend_conflict_source(source) + '''
let endsWithChecks = 0;
const endsWith = String.prototype.endsWith;
String.prototype.endsWith = function(...args) { endsWithChecks++; return endsWith.apply(this, args); };
const group = id => ({id, suffixes:Array.from({length:4000}, (_, i) => `${id}${i}.example.com`), keywords:[]});
const a = group('a'), b = group('b');
if (findDomainListConflict([a, b]) !== null) throw Error('false conflict');
if (endsWithChecks > 20000) throw Error('pairwise suffix checks: ' + endsWithChecks);
b.suffixes.push('sub.a3999.example.com');
const result = findDomainListConflict([a, b]);
if (result?.right.value !== 'a3999.example.com' || result.left.value !== 'sub.a3999.example.com')
    throw Error('missing late suffix conflict');
'''
        result = subprocess.run(['node', '-e', script], capture_output=True, text=True, timeout=15)
        self.assertEqual(result.returncode, 0, result.stderr)

    def native(self, source):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'cost.uc'
            path.write_text(source)
            result = subprocess.run(['ucode', str(path)], capture_output=True, text=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(result.stdout)

    def test_native_suffix_work_bound(self):
        # Instrument loop bodies, including both the former pair loop and index probes.
        functions, loops = re.subn(r'\b(?:for|while) \([^\n]+\) \{', r'\g<0> checks++;', native_conflict_source())
        self.assertGreaterEqual(loops, 2)
        single, disjoint, late = self.native('let checks=0;\n' + functions + '''
const group={id:'only',suffixes:[],keywords:[]};
for(let i=0;i<4000;i++) push(group.suffixes,'host'+i+'.example.com');
assert(findDomainGroupConflict([group])===null);
const single=checks;
const a={id:'a',suffixes:[],keywords:[]}, b={id:'b',suffixes:[],keywords:[]};
for(let i=0;i<1000;i++){push(a.suffixes,'a'+i+'.example.com');push(b.suffixes,'b'+i+'.example.com');}
checks=0; assert(findDomainGroupConflict([a,b])===null);
const disjoint=checks;
push(b.suffixes,'sub.a999.example.com');
checks=0; const hit=findDomainGroupConflict([a,b]);
assert(hit.left.value==='sub.a999.example.com' && hit.right.value==='a999.example.com');
print(sprintf('%J',[single,disjoint,checks]));
''')
        self.assertLessEqual(single, 4001)  # one group plus one visit per entry
        self.assertGreaterEqual(disjoint, 2000)
        self.assertLessEqual(max(disjoint, late), 20000)

    def test_native_pairwise_differential(self):
        rng = random.Random(42)
        suffixes = ['a.x.test', 'b.x.test', 'x.test', 'ax.test', 'v.a.x.test', 'api.org', 'other.org']
        keywords = ['api', 'ap', 'x', 'test', 'video', 'videostream']
        cases = [[dict(id=g, suffixes=[value], keywords=[])
                  for g, value in zip('aba', ['a.x.test', 'b.x.test', 'x.test'])]]
        for _ in range(500):
            cases.append([dict(id=rng.choice('abc'), suffixes=rng.choices(suffixes, k=rng.randrange(4)),
                               keywords=rng.choices(keywords, k=rng.randrange(3))) for _ in range(rng.randrange(2, 7))])
        hits = self.native(native_conflict_source() + '\nconst cases=' + json.dumps(cases) +
                           "; print(sprintf('%J',map(cases,(groups)=>findDomainGroupConflict(groups))));")
        self.assertEqual(len(hits), len(cases))
        for groups, hit in zip(cases, hits):
            self.assertEqual(hit, pairwise(groups), groups)

    def test_js_and_ucode_preserve_first_conflict_and_nonconflicts(self):
        uc = native_conflict_source()
        client = (APP / 'htdocs/luci-static/resources/view/homeproxy/client.js').read_text()
        js = frontend_conflict_source(client)
        cases = [
            [], [{'id':'one','suffixes':['example.com','sub.example.com'],'keywords':['ample']}],
            [{'id':'a','suffixes':['example.com'],'keywords':[]},{'id':'b','suffixes':['sub.example.com'],'keywords':[]}],
            [{'id':'a','suffixes':['x.test'],'keywords':['video']},{'id':'b','suffixes':['video.example'],'keywords':['vid']}],
            [{'id':'a','suffixes':['one.test','two.test'],'keywords':['first']},{'id':'b','suffixes':['two.test','one.test'],'keywords':['second']}],
            [{'id':'a','suffixes':['notexample.com'],'keywords':[]},{'id':'b','suffixes':['example.com'],'keywords':[]}],
            [{'id':'same','suffixes':['example.com'],'keywords':[]},{'id':'same','suffixes':['example.com'],'keywords':[]}],
            [{'id':'a','suffixes':['unrelated.test'],'keywords':['video']},{'id':'b','suffixes':['example.com'],'keywords':[]},{'id':'c','suffixes':['video.example.com'],'keywords':[]}],
            [{'id':'a','suffixes':['api.example.com','example.com'],'keywords':[]},{'id':'b','suffixes':['example.com'],'keywords':[]}],
            [{'id':'a','suffixes':[],'keywords':['videostream']},{'id':'b','suffixes':[],'keywords':['video']}],
            [{'id':'a','suffixes':['same.example'],'keywords':[]},{'id':'a','suffixes':['same.example'],'keywords':[]},{'id':'b','suffixes':['same.example'],'keywords':[]}]
        ]
        expected = [None, None, ('b','sub.example.com','a','example.com'),
                    ('b','video.example','a','video'), ('b','two.test','a','two.test'), None, None,
                    ('c','video.example.com','a','video'), ('b','example.com','a','api.example.com'),
                    ('b','video','a','videostream'), ('b','same.example','a','same.example')]
        for groups, want in zip(cases, expected):
            with self.subTest(groups=groups), tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / 'conflict.uc'
                path.write_text(uc + '\nprint(sprintf("%J",findDomainGroupConflict(' + json.dumps(groups) + ')));')
                result = subprocess.run(['ucode', str(path)], capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, 0, result.stderr)
                native = json.loads(result.stdout)
                result = subprocess.run(['node', '-e', js + '\nconsole.log(JSON.stringify(findDomainListConflict(' + json.dumps(groups) + ')));'], capture_output=True, text=True, timeout=10)
                self.assertEqual(result.returncode, 0, result.stderr)
                browser = json.loads(result.stdout)
                def normalized(value, frontend=False):
                    if value is None:
                        return None
                    return tuple(value[side]['group']['id'] if frontend and field=='group' else value[side][field]
                                 for side in ('left','right') for field in ('group','value'))
                self.assertEqual(normalized(native), want)
                self.assertEqual(normalized(browser, True), want)


if __name__ == '__main__':
    unittest.main()
