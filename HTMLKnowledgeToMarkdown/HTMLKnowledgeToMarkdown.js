// Global Script Include. Active, server only, accessible from this application scope only.
// Call from Scripts - Background in Global as an administrator.
// convert(id, {preview:true}) returns Markdown without inserting. convert(id) creates a draft.
var HTMLKnowledgeToMarkdown = Class.create();
HTMLKnowledgeToMarkdown.prototype = {
    convert: function (sourceId, options) {
        if (!gs.hasRole('admin')) throw Error('Administrator access required');
        if (options !== undefined && (!options || typeof options.preview !== 'boolean'))
            throw Error('Specify preview as a boolean');
        var preview = !!(options && options.preview);
        var id = String(sourceId || '').trim().toLowerCase();
        if (!/^[0-9a-f]{32}$/.test(id)) throw Error('Enter the source Knowledge article sys_id');
        function read(table) {
            var record = new GlideRecordSecure(table);
            if (!record.get(id) || !record.canRead()) throw Error('Missing or unreadable source in ' + table);
            return record;
        }
        function field(record, name) {
            if (!record.isValidField(name) || !record.getElement(name).canRead())
                throw Error('Missing or unreadable field ' + name);
            return String(record.getValue(name) || '');
        }
        // Resolve the extension from a real Knowledge record, never a caller-supplied table.
        var base = read('kb_knowledge');
        var table = field(base, 'sys_class_name');
        if (!/^[a-z][a-z0-9_]+$/.test(table)) throw Error('Invalid Knowledge class');
        var source = table === 'kb_knowledge' ? base : read(table);
        var html = field(source, 'u_kb_content');
        var kb = field(base, 'kb_knowledge_base');
        var category = field(base, 'kb_category');
        var title = field(base, 'short_description').trim();
        if (!kb || !title) throw Error('Source Knowledge base and short description are required');
        var markdown = this._htmlMarkdown(html);
        if (!markdown.replace(/&nbsp;|[\s#|*_.-]/gi,'')) throw Error('No convertible text in u_kb_content');
        var draft = new GlideRecordSecure('kb_knowledge');
        draft.newRecord();
        // Global Knowledge ACLs may make workflow_state read-only. Use the platform default.
        if (String(draft.getValue('workflow_state')) !== 'draft')
            throw Error('Knowledge default state is not draft. No article created');
        function limit(name) {
            if (!draft.isValidField(name)) throw Error('Missing destination field ' + name);
            return Number(draft.getElement(name).getED().getLength());
        }
        var capacity = limit('markdown'), suffix = ' (Markdown)';
        if (!(capacity > 0) || markdown.length > capacity)
            throw Error('Markdown length ' + markdown.length + ' exceeds destination capacity ' + capacity);
        var room = limit('short_description') - suffix.length;
        if (!(room > 0)) throw Error('Invalid short description capacity');
        title = title.slice(0,room).replace(/[\uD800-\uDBFF]$/,'').trim() + suffix;
        var result = {preview:preview, characters:markdown.length};
        if (preview) {
            result.markdown = markdown;
            return result;
        }
        var fields = {kb_knowledge_base:kb, short_description:title, article_type:'markdown',
            markdown:markdown, active:'1'};
        if (category) fields.kb_category = category;
        for (var key in fields) {
            if (!Object.prototype.hasOwnProperty.call(fields,key)) continue;
            if (!draft.isValidField(key) || !draft.getElement(key).canWrite())
                throw Error('Missing or non-writable destination field ' + key);
            draft.setValue(key, fields[key]);
        }
        if (!draft.canCreate()) throw Error('Cannot create a Knowledge article');
        var newId = draft.insert();
        if (!newId) throw Error('Draft insert failed. Check Knowledge permissions and mandatory fields');
        result.sys_id = String(newId);
        var saved = new GlideRecordSecure('kb_knowledge');
        if (!saved.get(result.sys_id) || String(saved.getValue('workflow_state')) !== 'draft' ||
            String(saved.getValue('article_type')) !== 'markdown' || String(saved.getValue('sys_class_name')) !== 'kb_knowledge' ||
            String(saved.getValue('kb_knowledge_base')) !== kb || (category && String(saved.getValue('kb_category')) !== category) ||
            String(saved.getValue('markdown') || '').replace(/\r\n/g,'\n') !== markdown)
            throw Error('Insert returned ' + result.sys_id + ' but verification failed. Inspect it before retrying');
        result.number = String(saved.getValue('number') || '');
        result.state = 'draft';
        return result;
    },

    // Convert the supported Knowledge HTML subset to text and pipe tables.
    // No DOM, remote resource loading, or execution of article markup.
    _htmlMarkdown: function (html) {
        var named={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' ',ensp:' ',emsp:' ',
            ndash:'\u2013',mdash:'\u2014',lsquo:'\u2018',rsquo:'\u2019',ldquo:'\u201c',rdquo:'\u201d',
            bull:'\u2022',hellip:'\u2026',le:'\u2264',ge:'\u2265',times:'\u00d7',shy:''};
        function decode(s) {
            return s.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi,function(all,k){
                if (k.charAt(0)!=='#') return Object.prototype.hasOwnProperty.call(named,k)?named[k]:all;
                var hex=k.charAt(1).toLowerCase()==='x', n=parseInt(k.slice(hex?2:1),hex?16:10);
                if (!n || n>1114111 || (n>=55296 && n<=57343)) return all;
                if (n<65536) return String.fromCharCode(n);
                n-=65536;
                return String.fromCharCode(55296+(n>>10),56320+(n&1023));
            }).replace(/[\u200b\ufeff]/g,'').replace(/\s+/g,' ');
        }
        var lines=[], line='', rows=null, row=null, cell=null, caption=false;
        var lists=[], indent='', link='', prefix='';
        function append(text) {
            if (cell!==null) cell+=text;
            else if (rows!==null && !caption) { if (text.trim()) invalid(); }
            else line+=text;
        }
        function blank() {
            if (cell===null && lines.length && lines[lines.length-1]) lines.push('');
        }
        function flush() {
            if (cell!==null) { cell+=' '; return; }
            var v=line.trim();
            if (v) {
                lines.push(indent+prefix+v);
                prefix='';
                indent='';
            }
            line='';
        }
        function href(tag) {
            var match=/\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
            if (!match) return '';
            var u=decode(match[1]||match[2]||match[3]||'').trim();
            if (!/^(?:https?:\/\/|mailto:|\/(?!\/)|#|[a-z0-9_]+\.do\?)/i.test(u) || /[<>"'\\\s]/.test(u)) return '';
            return u.replace(/\(/g,'%28').replace(/\)/g,'%29').replace(/\|/g,'%7C');
        }
        function invalid(reason) {
            var message='Unsupported HTML table layout. '+(reason || 'Check table, row and cell structure');
            throw Error(message);
        }
        var height=1, width=1, expanded=0, repeated=0;
        function span(size) {
            if (!/^\d+$/.test(size) || Number(size)<1 || Number(size)>256)
                invalid('Expected a cell span between 1 and 256');
            return Number(size);
        }
        function expandTable() {
            // Reserve each rectangular range before placing the next source cell.
            var grid=rows.map(function(){return [];});
            rows.forEach(function(cells,y){
                var x=0;
                cells.forEach(function(c){
                    while (grid[y][x]!==undefined) x++;
                    if (y+c.h>rows.length) invalid('Row span extends past the table');
                    expanded+=c.w*c.h;
                    repeated+=(c.w*c.h-1)*c.text.length;
                    if (expanded>65536 || repeated>262144) invalid('Expanded table exceeds size limit');
                    for (var r=y;r<y+c.h;r++) {
                        for (var col=x;col<x+c.w;col++) {
                            if (grid[r][col]!==undefined) invalid('Overlapping merged cells');
                            grid[r][col]=c.text;
                        }
                    }
                    x+=c.w;
                });
                if (!grid[y].length || grid[y].length!==grid[0].length)
                    invalid('Empty row or inconsistent column count after expanding merged cells');
                for (var i=0;i<grid[y].length;i++)
                    if (grid[y][i]===undefined) invalid('Gap between merged cells');
            });
            return grid;
        }
        function finishCell() {
            if (cell===null) return;
            if (row===null) invalid();
            row.push({text:cell.replace(/\s+/g,' ').trim().replace(/\|/g,'&#124;'),h:height,w:width});
            cell=null;
        }
        function finishRow() {
            finishCell();
            if (row===null) return;
            rows.push(row);
            row=null;
        }
        html=html.replace(/<!--[\s\S]*?-->/g,'')
            .replace(/<(script|style|head|iframe|template|noscript|svg|object|audio|video)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,'');
        if (/<(?:script|style|head|iframe|template|noscript|svg|object|audio|video)\b|<!--/i.test(html)) {
            throw Error('Incomplete HTML');
        }
        var token=/<\/?[a-z][\w:-]*(?:"[^"]*"|'[^']*'|[^'"<>])*>|<![^>]*>|[^<]+|</gi, m;
        while ((m=token.exec(html))) {
            var s=m[0], tag=/^<(\/?)([\w:-]+)/.exec(s);
            if (!tag) {
                if (s.indexOf('<!')===0) continue;
                var text=decode(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
                    .replace(/([\\`*_[\]])/g,'\\$1');
                append(text);
                continue;
            }
            var close=!!tag[1], t=tag[2].toLowerCase();
            if (t==='table') {
                if (!close) {
                    if (rows!==null) invalid('Nested table');
                    flush(); blank(); rows=[];
                } else {
                    if (rows===null || caption) invalid();
                    finishRow();
                    if (!rows.length) invalid();
                    if (lines.length && /^\|/.test(lines[lines.length-1])) lines.push('');
                    expandTable().forEach(function(r,i){
                        lines.push('| '+r.join(' | ')+' |');
                        if (!i) lines.push('| '+r.map(function(){return '---';}).join(' | ')+' |');
                    });
                    rows=null; blank();
                }
            } else if (t==='caption') {
                caption=!close;
                if (close) flush();
            } else if (t==='tr') {
                if (rows===null) invalid();
                finishRow();
                if (!close) row=[];
            } else if (t==='td' || t==='th') {
                if (row===null) invalid();
                finishCell();
                if (!close) {
                    height=width=1;
                    var attr, seen={}, attrs=/"[^"]*"|'[^']*'|\s(rowspan|colspan)\b(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gi;
                    while ((attr=attrs.exec(s))) {
                        if (!attr[1]) continue;
                        var name=attr[1].toLowerCase();
                        if (seen[name]) invalid('Duplicate span attribute');
                        seen[name]=true;
                        var size=span((attr[2] || attr[3] || attr[4] || '').trim());
                        if (name==='rowspan') height=size;
                        else width=size;
                    }
                    cell='';
                }
            } else if (t==='strong' || t==='b') {
                append('**');
            } else if (t==='em' || t==='i') {
                append('*');
            } else if (t==='a') {
                if (!close) {
                    link=href(s);
                    if (link) append('[');
                } else if (link) {
                    append(']('+link+')');
                    link='';
                }
            } else if (t==='ul' || t==='ol') {
                flush();
                if (close) lists.pop();
                if (!lists.length) blank();
                if (!close) lists.push(t==='ol' ? 1 : 0);
            } else if (t==='li' || /^h[1-6]$/.test(t)) {
                flush();
                if (close) {prefix='';indent='';}
                else if (t==='li') {
                    var depth=lists.length-1;
                    var marker=lists[depth] ? String(lists[depth]++)+'. ' : '- ';
                    if (cell!==null) append(marker);
                    else {
                        indent=new Array(Math.max(0,depth)+1).join('    ');
                        prefix=marker;
                    }
                } else if (cell===null) {
                    blank();
                    prefix=new Array(Number(t.charAt(1))+1).join('#')+' ';
                }
                if (close && t!=='li') blank();
            } else if (/^(p|div|br|hr|section|article|blockquote)$/.test(t)) {
                flush();
                if (!lists.length && t!=='br') blank();
                if (t==='hr' && !close && cell===null) lines.push('---','');
            }
        }
        if (rows!==null) invalid('Unclosed table');
        flush();
        return lines.join('\n').trim();
    },

    type: 'HTMLKnowledgeToMarkdown'
};
