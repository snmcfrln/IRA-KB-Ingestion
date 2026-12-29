var PolicyReference=Class.create();
PolicyReference.prototype={
    _ids:function(input){
        var out=[];
        String(input||'').trim().toLowerCase().split(/[\s,;]+/).forEach(function(id){
            if(!id) return;
            if(!/^[0-9a-f]{32}$/.test(id)) throw Error('Expected comma separated sys_ids');
            if(out.indexOf(id)<0) out.push(id);
        });
        return out;
    },
    _get:function(table,id){
        var g=new GlideRecordSecure(table);
        if(!g.get(id)) throw Error('Missing or unreadable '+table+' '+id);
        return g;
    },
    // Kept for existing v1 ACLs so historical downloads still enforce source access.
    canReadSources:function(list){
        if(!list) return false;
        try{
            var self=this;
            return this._ids(list).every(function(id){
                var a=self._get('kb_knowledge',id);
                return !!self._body(a).value;
            });
        }catch(e){return false;}
    },
    _sources:function(list,kb){
        var ids=this._ids(list),bases=this._ids(kb);
        if((!!ids.length===!!bases.length)||bases.length>1) throw Error('Supply either article IDs or one Knowledge base ID');
        if(ids.length>10) throw Error('Select at most ten distinct article IDs or supply one Knowledge base ID');
        if(bases.length){
            this._get('kb_knowledge_base',bases[0]);
            var a=new GlideRecordSecure('kb_knowledge');
            a.addQuery('kb_knowledge_base',bases[0]);
            a.orderBy('number');a.orderBy('sys_id');a.query();
            while(a.next()) ids.push(a.getUniqueValue());
        }
        if(!ids.length) throw Error('No readable articles in Knowledge base');
        return ids;
    },
    _body:function(a){
        var row=a,field='text',value='',fallback=false;
        if(a.getValue('article_type')==='markdown'){
            field='markdown';value=a.getValue(field);
        }else{
            var table=a.getRecordClassName();
            if(table && table!=='kb_knowledge') row=this._get(table,a.getUniqueValue());
            if(row.isValidField('u_kb_content')){
                if(!row.getElement('u_kb_content').canRead()) throw Error('Cannot read custom policy content');
                value=row.getValue('u_kb_content');
                if(value && value.trim()) field='u_kb_content';
                else fallback=true;
            }
            if(field==='text') value=a.getValue('text');
        }
        if(!value || !value.trim()) throw Error('Empty body in '+a.getValue('number'));
        return {field:field,value:value,fallback:fallback};
    },
    _oneId:function(ref){
        var id=String(ref && typeof ref.getUniqueValue==='function'?ref.getUniqueValue():ref||'').trim().toLowerCase();
        if(!/^[a-f0-9]{32}$/.test(id)) throw Error('Choose exactly one section and one destination Knowledge base');
        return id;
    },
    _catalog:function(input){
        var id=this._oneId(input),section=this._get('sn_smart_asmt_section',id);
        if(!/^(true|1)$/.test(section.getValue('active'))) throw Error('Inactive section');
        var name=section.getValue('name'),template=section.getValue('assessment_template');
        if(!name) throw Error('Missing or unreadable section name');
        var q=new GlideRecordSecure('sn_smart_asmt_question'),questions=[];
        q.addQuery('section',id);q.addQuery('active',true);q.orderBy('order');q.orderBy('sys_id');q.query();
        while(q.next()){
            if(q.getValue('assessment_template') && q.getValue('assessment_template')!==template) throw Error('Template mismatch');
            var label=q.getValue('label');
            if(!label) throw Error('Unreadable question label');
            questions.push({id:q.getUniqueValue(),updated:q.getValue('sys_updated_on'),
                item:{q:'Q'+(questions.length+1),section:name,label:label,
                    guidance:q.getValue('guidance_statement')||q.getValue('guidance_text')||''}});
        }
        if(!questions.length) throw Error('No readable active questions directly in the selected section');
        return {id:id,name:name,updated:section.getValue('sys_updated_on'),questions:questions};
    },
    _parts:function(a,body){
        if(body.field!=='markdown') return new PolicyHtml().passages(body.value);
        var parts=[],heading='Introduction';
        body.value.replace(/\r/g,'').split(/\n[ \t]*\n|(?=^#{1,6} )/m).forEach(function(block){
            var title=/^#{1,6} (.+)(?:\n|$)/.exec(block);
            if(title){heading=title[1];block=block.slice(title[0].length);}
            if(block.trim()) parts.push({section:heading,text:block.trim()});
        });
        return parts;
    },
    _extract:function(ids){
        var self=this,docs=[],parts=[];
        ids.forEach(function(id,i){
            var a=self._get('kb_knowledge',id),body=self._body(a),blocks=self._parts(a,body);
            if(!blocks.length) throw Error('No readable passages in '+a.getValue('number'));
            var doc={key:'D'+(i+1),id:id,number:a.getValue('number'),title:a.getValue('short_description'),
                state:a.getValue('workflow_state'),updated:a.getValue('sys_updated_on'),field:body.field,fallback:body.fallback};
            // Preserve an explicit introductory applicability sentence once per source.
            var scope=blocks[0].text.match(/(?:^|[.!?]\s+)((?:This [^.]{1,48} )?applies to [^.!?]{1,350}[.!?])/i);
            if(scope) doc.applies=scope[1];
            docs.push(doc);
            blocks.forEach(function(b){
                var lines=b.text.split('\n'),chunk='',prefix='';
                if(b.text.length>16000 && lines.length>1){
                    if(lines[0].indexOf('Table measure:')===0) prefix=lines.shift()+'\n';
                    else if(/^\s*\|?[\s:|-]+$/.test(lines[1])) prefix=lines.splice(0,2).join('\n')+'\n';
                    else if(lines[0].indexOf(' | ')>=0) prefix=lines.shift()+'\n';
                    else if(b.text.indexOf(' | ')>=0) throw Error('Cannot split table safely in '+doc.number);
                }
                function emit(){
                    if(chunk.trim()) parts.push({id:'P'+(parts.length+1),doc:doc.key,section:b.section,text:prefix+chunk.trim()});
                    chunk='';
                }
                lines.forEach(function(line){
                    if(line.length+prefix.length>16000) throw Error('Oversize unsplittable passage in '+doc.number);
                    if(chunk.length+line.length+prefix.length>16000) emit();
                    chunk+=line+'\n';
                });
                emit();
            });
        });
        return {docs:docs,parts:parts};
    },
    _groups:function(items,maxCount,limit){
        var groups=[],group=[],size=0;
        items.forEach(function(item){
            var n=JSON.stringify(item).length+1;
            if(n>limit) throw Error('One item exceeds the skill request budget');
            if(group.length>=maxCount || size+n>limit){groups.push(group);group=[];size=0;}
            group.push(item);size+=n;
        });
        if(group.length) groups.push(group);
        return groups;
    },
    _ask:function(mode,packet,check,retryOnly){
        var match=mode==='match',cap=match?'c8b4d9130346432b819a5b652fe96492':'bda5a36588884bf7a32a95d114ca5cc0';
        var config=match?'f0f417e5aa1f4e3781e5550f4088142d':'7f62a431fa4f42bb9f8ae4be9b91c3ab';
        var input=JSON.stringify(packet);
        if(input.length>90000) throw Error('Oversize skill request');
        for(var attempt=retryOnly?1:0;attempt<2;attempt++){
            this.calls++;
            var res=sn_one_extend.OneExtendUtil.execute({mode:'sync',executionRequests:[
                {capabilityId:cap,meta:{skillConfigId:config},payload:{packet:input}}
            ]});
            var out=res && res.capabilities && res.capabilities[cap];
            if(!out || out.status!=='success'){
                if(!attempt) continue;
                throw Error('Reference skill failed: '+mode);
            }
            try{
                var data=out.response;
                for(var d=0;d<6;d++){
                    if(typeof data==='string') data=JSON.parse(data.trim());
                    else if(data && data.model_output) data=data.model_output;
                    else break;
                }
                if(!data || !Array.isArray(data.rows) || data.rows.length!==packet.questions.length) throw Error('Incomplete '+mode+' rows');
                return packet.questions.map(function(q){
                    var rows=data.rows.filter(function(r){return r && r.q===q.q;});
                    if(rows.length!==1) throw Error('Missing or duplicate '+q.q);
                    return check(rows[0],q,attempt);
                });
            }catch(e){if(attempt) throw Error('Invalid '+mode+' output: '+e.message);}
        }
    },
    _find:function(items,parts,refs,recheck){
        var self=this;
        this._groups(items,15,18000).forEach(function(qs){
            self._groups(parts,180,42000).forEach(function(ps){
                var found=self._ask('match',{questions:qs,passages:ps,independentGapCheck:recheck},function(r){
                    if(!Array.isArray(r.refs) || r.refs.some(function(id){return !ps.some(function(p){return p.id===id;});}))
                        throw Error('Invalid match reference');
                    return r;
                });
                found.forEach(function(r){
                    r.refs.forEach(function(id){if(refs[r.q].indexOf(id)<0) refs[r.q].push(id);});
                });
            });
        });
    },
    _check:function(r,q,parts,attempt){
        function rejectCitation(reason){
            var error=Error(reason+' for '+q.q);
            error.citationIssue=reason;
            throw error;
        }
        if(['covered','review','gap'].indexOf(r.status)<0) throw Error('Invalid status');
        if(!Array.isArray(r.citations)) rejectCitation('Missing citation list');
        var text='',ids=[],basis='',issues=[],actors=[],checks=[];
        ['rule','scope','exceptions','proof'].forEach(function(k){
            if(typeof r[k]!=='string') throw Error('Missing rule fields');
            r[k]=r[k].replace(/\s+/g,' ').trim();text+=' '+r[k];
        });
        r.citations.forEach(function(c){
            if(!c || q.refs.indexOf(c.id)<0) rejectCitation('Invalid source');
            if(typeof c.quote!=='string' || !c.quote.trim()) rejectCitation('Missing quotation');
            var part=parts[Number(c.id.slice(1))-1];
            if(!part || part.id!==c.id) throw Error('Unknown passage');
            if(part.text.replace(/\s+/g,' ').indexOf(c.quote.trim().replace(/\s+/g,' '))<0) rejectCitation('Unverified quotation');
            var actor=part.text.match(/^(?:The )?([a-z][a-z -]{1,45}) must /i);
            if(actor && actors.indexOf(actor[1])<0) actors.push(actor[1]);
            var duties=part.text.match(/(?:^|[.!?]\s+)(?:record|document|retain|provide) (?:the )?[^.!?]{4,160}(?=[.!?]|$)/gi)||[];
            duties.forEach(function(duty){
                duty=duty.replace(/^[.!?]\s+/,'');
                var words=duty.toLowerCase().replace(/ as justification$/,'').match(/[a-z]{4,}/g)||[];
                if(words.slice(1).some(function(w){return text.toLowerCase().indexOf(w)<0;})){
                    issues.push('check required documentation');
                    if(checks.indexOf(duty)<0) checks.push(duty);
                }
            });
            if(ids.indexOf(c.id)<0) ids.push(c.id);
            basis+=' '+part.text;
        });
        if(r.status==='gap'){
            if(ids.length || text.trim()) throw Error('Conflicting gap');
        }else if(!ids.length) rejectCitation('Uncited rule');
        else if(!r.rule) throw Error('Missing rule');
        var missing=actors.filter(function(a){return text.toLowerCase().indexOf(a.toLowerCase())<0;});
        if(missing.length) r.rule='Responsible party in the cited policy: '+missing.join(', ')+'. '+r.rule;
        if(issues.length){
            if(!attempt) throw Error('Recheck citations and required evidence for '+q.q);
            r.status='review';r.issue=issues[0];r.checks=checks;
        }
        var numbers=function(s){return s.replace(/(\d),(?=\d{3}\b)/g,'$1').match(/\d+(?:\.\d+)?%?/g)||[];};
        var allowed=numbers(basis);
        if(numbers(text).some(function(n){return allowed.indexOf(n)<0;})){
            r.status='review';r.rule='Numerical detail could not be verified. Consult the cited policy.';
            r.scope=r.exceptions=r.proof='';
        }
        r.ids=ids;
        return r;
    },
    _compose:function(items,parts,refs){
        var self=this,answers={},queue=[],selected={},size=0;
        function validate(r,q,attempt){
            try{return {answer:self._check(r,q,parts,attempt)};}
            catch(e){
                if(!e.citationIssue) throw e;
                return {issue:e.citationIssue};
            }
        }
        function flush(){
            if(!queue.length) return;
            var subset=parts.filter(function(p){return selected[p.id];});
            var rows=self._ask('compose',{questions:queue,passages:subset},validate);
            rows.forEach(function(result,i){
                var q=queue[i];
                if(result.issue){
                    // Never carry a rejected rule or another question's evidence into the retry.
                    result=self._ask('compose',{
                        questions:[q],
                        passages:subset.filter(function(p){return q.refs.indexOf(p.id)>=0;}),
                        citationCheck:result.issue+'. Use only IDs in refs and exact non-empty quotations from passage text.'
                    },validate,true)[0];
                }
                answers[q.q]=result.answer || {status:'review',ids:[],issue:result.issue+
                    ' after retry. No rule included. Check the original policy articles manually'};
            });
            queue=[];selected={};size=0;
        }
        items.forEach(function(item){
            var ids=refs[item.q];
            if(!ids.length){answers[item.q]={status:'gap',ids:[]};return;}
            var q={q:item.q,section:item.section,label:item.label,guidance:item.guidance,refs:ids};
            var bytes=JSON.stringify(q).length+2;
            ids.forEach(function(id){bytes+=JSON.stringify(parts[Number(id.slice(1))-1]).length+1;});
            if(bytes>85000){
                answers[item.q]={status:'review',rule:'Evidence exceeds the safe review window. Review the sources manually.',ids:ids};
                return;
            }
            if(size+bytes>85000 || queue.length>=5) flush();
            queue.push(q);size+=bytes;
            ids.forEach(function(id){selected[id]=true;});
        });
        flush();return answers;
    },
    _analyse:function(cat,source){
        var items=cat.questions.map(function(x){return x.item;}),refs={};
        items.forEach(function(q){refs[q.q]=[];});
        this._find(items,source.parts,refs,false);
        var answers=this._compose(items,source.parts,refs);
        var gaps=items.filter(function(q){return answers[q.q].status==='gap';});
        if(gaps.length){
            var second={};
            gaps.forEach(function(q){second[q.q]=[];});
            this._find(gaps,source.parts.slice().reverse(),second,true);
            var extra=this._compose(gaps,source.parts,second);
            gaps.forEach(function(q){
                var row=extra[q.q];
                if(row.status!=='gap') row.status='review';
                answers[q.q]=row;
            });
        }
        return answers;
    },
    // Index source definitions independently of AI passage selection. Keep original
    // wording and provenance. A glossary match alone cannot turn a gap into a rule.
    _definitions:function(cat,source,answers){
        var entries=[],terms={};
        function words(s){
            return ' '+String(s||'').toLowerCase().replace(/[^a-z0-9\u00c0-\uffff]+/g,' ').trim()+' ';
        }
        function add(term,p,text){
            term=String(term).replace(/^[\s*_"'“”‘’#-]+|[\s*_"'“”‘’]+$/g,'').replace(/^(?:a|an|the)\s+/i,'').trim();
            if(!term || term.length>100 || term.split(/\s+/).length>10 || !text.trim()) return;
            var key=words(term),body=text.trim(),identity=JSON.stringify([p.doc,p.section,key,body]);
            if(terms[identity]) return;
            terms[identity]=true;
            entries.push({term:term,key:key,doc:p.doc,path:p.section,text:body,questions:[]});
        }
        source.parts.forEach(function(p){
            var heading=p.section||'',glossary=/\b(?:definitions?|glossary|defined terms|terminology)\b/i.test(heading);
            var leaf=heading.split(' / ').pop();
            if(glossary && !/\b(?:definitions?|glossary|defined terms|terminology)\b/i.test(leaf))
                add(leaf,p,p.text);
            p.text.split(/\n/).forEach(function(raw){
                var line=raw.trim().replace(/^[-*]\s+/,'');
                if(!line) return;
                if(glossary && line.indexOf('|')>=0){
                    var cells=line.replace(/^\||\|$/g,'').split('|');
                    var term=cells[0].trim().replace(/^.*? = /,'');
                    if(cells.length>1 && !/^(?:terms?|word|name|acronym|[-:\s]+)$/i.test(term))
                        add(term,p,cells.slice(1).join(' | ').replace(/^.*? = /,''));
                    return;
                }
                var m=glossary && /^(.{1,90}?)(?:\s+[-–—]\s+|:\s+)(.+)$/.exec(line);
                if(m){add(m[1],p,line);return;}
                // Multiple defined terms can share one paragraph. Preserve examples,
                // qualifications and exceptions until the next definition starts.
                var re=/(^|[.!?]\s+)([^.!?;\n]{1,90}?)\s+(?:means?|refers? to|is defined as|are defined as|includes?)\s+/gi;
                var found=[],match;
                while((match=re.exec(line))!==null){
                    if(!glossary && /includes?\s+$/i.test(match[0]) && /\b(?:must|shall|should|may)\b/i.test(match[2])) continue;
                    found.push({term:match[2],start:match.index+match[1].length});
                }
                found.forEach(function(x,i){add(x.term,p,line.slice(x.start,found[i+1]?found[i+1].start:line.length));});
            });
        });
        cat.questions.forEach(function(row){
            var item=row.item,r=answers[item.q];
            if(!r || r.status==='gap' || !r.ids.length) return;
            var text=[item.label,r.rule,r.scope,r.exceptions,r.proof].join(' '),used={},done={};
            r.ids.forEach(function(id){
                var p=source.parts[Number(id.slice(1))-1];used[p.doc]=true;
                if(!/\b(?:definitions?|glossary|defined terms|terminology)\b/i.test(p.section)) text+=' '+p.text;
            });
            // A non-governing example ("regardless of ...") does not import a
            // definition from a different document into this rule.
            var corpus=words(text.replace(/\b(?:regardless of|irrespective of)\s+[^.,;!?]+/gi,' ')),changed=true,meanings={};
            while(changed){
                changed=false;
                entries.forEach(function(e,i){
                    if(done[i]) return;
                    var singular=e.key.replace(/s $/,' '),plural=e.key.slice(0,-1)+'s ';
                    if(corpus.indexOf(e.key)<0 && corpus.indexOf(plural)<0 &&
                       (singular===e.key || corpus.indexOf(singular)<0)) return;
                    done[i]=true;changed=true;
                    var normalized=words(e.text);
                    var previous=meanings[e.key];
                    if(previous && previous!==normalized){
                        r.status='review';r.issue='multiple definitions for '+e.term+' — verify scope and precedence';
                    }
                    if(!used[e.doc]){
                        r.status='review';r.issue='verify applicability of the definition from '+e.doc;
                    }
                    meanings[e.key]=normalized;
                    e.questions.push(item.q);
                    // Prefer the sourced definition over a repeated scope sentence.
                    // Keep qualifiers, partial paraphrases and all operative rules.
                    if(r.scope){
                        var exact=normalized.trim().replace(/^(a|an|the) /,'');
                        r.scope=r.scope.replace(/[^.!?]+[.!?]+|[^.!?]+$/g,function(sentence){
                            return words(sentence).trim().replace(/^(a|an|the) /,'')===exact?'':sentence;
                        }).trim();
                    }
                    corpus+=normalized;
                });
            }
        });
        return entries.filter(function(e){return e.questions.length;});
    },
    _render:function(cat,source,answers){
        function clean(s){return String(s||'').replace(/\s+/g,' ').trim().replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/([\[\]])/g,'\\$1');}
        var used={},counts={covered:0,review:0,gap:0},body=[],seen={};
        var definitions=this._definitions(cat,source,answers);
        if(definitions.length){
            body.push('## Applicable definitions');
            body.push(definitions.map(function(d){
                used[d.doc]=true;
                return '- **'+clean(d.term)+'** ('+d.questions.join(', ')+') — '+clean(d.text)+' ['+d.doc+' / '+clean(d.path)+']';
            }).join('\n'));
        }
        cat.questions.forEach(function(row){
            var item=row.item,r=answers[item.q];
            if(!r) throw Error('Missing question '+item.q);
            counts[r.status]++;
            body.push('## '+item.q+' — '+clean(item.label));
            if(r.status==='gap'){body.push('**No rule found** in the selected article bodies after two scans.');return;}
            if(r.status==='review') body.push('**Review required** — '+(r.issue||'Check applicability, conflicting rules and citations before use')+'.');
            if(!r.ids.length) return;
            var ids=r.ids.slice().sort(),key=JSON.stringify([ids,r.rule,r.scope,r.exceptions,r.proof,r.checks]);
            if(seen[key]){body.push('Same rule and sources as '+seen[key]+'.');return;}
            seen[key]=item.q;
            var lines=[clean(r.rule)],cites=[];
            if(r.scope) lines.push('- Scope: '+clean(r.scope));
            if(r.exceptions) lines.push('- Exceptions: '+clean(r.exceptions));
            if(r.proof) lines.push('- Required evidence: '+clean(r.proof));
            (r.checks||[]).forEach(function(duty){lines.push('- Verify source requirement: “'+clean(duty)+'”');});
            r.ids.forEach(function(id){
                var p=source.parts[Number(id.slice(1))-1],ref=p.doc+' / '+clean(p.section);
                used[p.doc]=true;
                if(cites.indexOf(ref)<0) cites.push(ref);
            });
            lines.push('- Sources: '+cites.join(' · '));body.push(lines.join('\n'));
        });
        var docs=source.docs.map(function(d){
            return '- '+clean(d.number)+' — '+d.key+' · '+clean(d.title)+' · '+d.state+' · '+d.updated+' UTC · '+d.field+
                (d.fallback?' (custom field empty, verify fallback)':'')+(used[d.key]?(d.applies?'\n  - '+clean(d.applies):''):' · no cited rule');
        });
        var summary=source.docs.length+(source.docs.length===1?' article':' articles')+' · '+
            cat.questions.length+(cat.questions.length===1?' question':' questions')+' · '+
            counts.covered+' covered · '+counts.review+' review · '+counts.gap+(counts.gap===1?' gap':' gaps');
        var md=['# '+clean(cat.name),'Policy reference · Article bodies only · Attachments excluded',summary,
            '## Sources',docs.join('\n')].concat(body).join('\n\n')+'\n';
        return {md:md,summary:summary};
    },
    _destination:function(destination){
        var kb=this._oneId(destination),base=this._get('kb_knowledge_base',kb);
        if(!/^(true|1)$/.test(base.getValue('active'))) throw Error('Choose an active destination Knowledge base');
        var draft=new GlideRecordSecure('kb_knowledge');
        draft.initialize();
        draft.setValue('kb_knowledge_base',kb);
        if(!draft.canCreate() || String(draft.getValue('kb_knowledge_base'))!==kb)
            throw Error('Cannot create a draft in this destination');
        return draft;
    },
    _save:function(draft,cat,text){
        if(!text || !text.trim()) throw Error('Empty reference. No draft created.');
        if(text.length>65000) throw Error('Policy reference has '+text.length+' characters. Markdown limit is 65000. Select fewer sources. No draft created.');
        draft.setValue('short_description',('Policy reference | '+cat.name).slice(0,100));
        draft.setValue('workflow_state','draft');
        draft.setValue('article_type','markdown');
        draft.setValue('markdown',text);
        if(draft.getValue('markdown')!==text || draft.getValue('article_type')!=='markdown')
            throw Error('Cannot set complete Markdown body. No draft created.');
        var kb=draft.getValue('kb_knowledge_base'),id=draft.insert();
        if(!id) throw Error('Knowledge draft insert failed: '+draft.getLastErrorMessage());
        var saved=this._get('kb_knowledge',String(id));
        if(saved.getValue('workflow_state')!=='draft' || saved.getValue('article_type')!=='markdown' ||
            saved.getValue('kb_knowledge_base')!==kb || saved.getValue('markdown')!==text)
            throw Error('Check saved article '+id+' before retrying. Stored values differ.');
        return String(id);
    },
    build:function(list,base,section,destination){
        if(!gs.hasRole('admin')) throw Error('Policy reference generation requires admin');
        var draft=this._destination(destination),cat=this._catalog(section),ids=this._sources(list,base),self=this;
        this.calls=0;
        var source=this._extract(ids),answers=this._analyse(cat,source),result=this._render(cat,source,answers);
        if(ids.join(',')!==this._sources(list,base).join(',') ||
            JSON.stringify(cat)!==JSON.stringify(this._catalog(section)) ||
            source.docs.some(function(doc){return self._get('kb_knowledge',doc.id).getValue('sys_updated_on')!==doc.updated;}))
            throw Error('Inputs changed during generation. Restart the run.');
        return this._save(draft,cat,result.md);
    },
    type:'PolicyReference'
};
