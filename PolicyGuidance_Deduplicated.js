var PolicyGuidance = Class.create();
PolicyGuidance.prototype = {
    _normalize: function(html, source, evidence) {
        var passages=new PolicyHtml().passages(html);
        if(!passages.length) throw new Error('No readable policy text in '+source);
        passages.forEach(function(p){
            evidence.push({id:'P'+(evidence.length+1),source:source,section:p.section,text:p.text});
        });
    },

    _skill: function(id, config, packet) {
        var response = sn_one_extend.OneExtendUtil.execute({mode:'sync',executionRequests:[{
            capabilityId:id,meta:{skillConfigId:config},payload:{packet:JSON.stringify(packet)}
        }]});
        var result = response.capabilities[id];
        if(!result || result.status!=='success') throw new Error('Evidence skill failed '+id+' '+(result && result.error));
        try {
            return this._validate(result.response,packet);
        } catch(e){
            if(packet.format_retry) throw e;
            var retry=JSON.parse(JSON.stringify(packet));
            retry.format_retry='Return every question once using only q, status and refs. refs must be an array of passage IDs.';
            return this._skill(id,config,retry);
        }
    },

    _validate: function(response,packet) {
        // Unwrap OneExtend responses before checking question and passage references.
        var rows=response;
        for(var depth=0;depth<6;depth++){
            if(typeof rows==='string'){
                rows=JSON.parse(rows);
            } else if(rows && rows.model_output && Object.keys(rows).length===1){
                rows=rows.model_output;
            } else break;
        }
        if(rows && Array.isArray(rows.rows) && Object.keys(rows).length===1) rows=rows.rows;
        else throw new Error('Expected policy mapping rows');
        if(!rows.every(function(r){
            return r && Object.keys(r).length===3 && typeof r.q==='string' &&
                typeof r.status==='string' && /^(supported|ambiguous|insufficient)$/.test(r.status) &&
                Array.isArray(r.refs) && r.refs.every(function(ref){return typeof ref==='string';});
        })) throw new Error('Invalid policy mapping row');
        return packet.questions.map(function(q){
            var match=rows.filter(function(r){return r.q===q.q;});
            var item=match[0]||{}, refs=Array.isArray(item.refs)?item.refs:[];
            var valid=packet.evidence.filter(function(p){return refs.indexOf(p.id)>=0;}).map(function(p){return p.id;});
            var status=item.status;
            if(match.length!==1 || refs.length!==valid.length ||
               (status==='supported' && !valid.length) || (status==='insufficient' && valid.length)) status='ambiguous';
            return {q:q.q,status:status,refs:valid};
        });
    },

    prepare: function(ids,name,destination) {
        var kbId=String(destination && typeof destination.getUniqueValue==='function' ?
            destination.getUniqueValue() : destination || '').trim().toLowerCase();
        var base=new GlideRecordSecure('kb_knowledge_base');
        if(!/^[a-f0-9]{32}$/.test(kbId) || !base.get(kbId))
            throw new Error('Choose a readable destination Knowledge base');
        if(!/^(1|true)$/.test(String(base.getValue('active'))))
            throw new Error('Destination Knowledge base must be active');
        if(!String(name||'').trim()) throw new Error('Assessment section name is required');
        var draft=new GlideRecordSecure('kb_knowledge');
        draft.initialize();
        draft.setValue('kb_knowledge_base',kbId);
        if(!draft.canCreate() || String(draft.getValue('kb_knowledge_base'))!==kbId)
            throw new Error('Cannot create a Knowledge article in this destination');
        var section=new GlideRecordSecure('sn_smart_asmt_section');
        section.addQuery('name',String(name).trim());
        section.query();
        if(!section.next()) throw new Error('Section not found');
        var sectionId=section.getUniqueValue();
        name=section.getValue('name');
        var description=section.getValue('description')||'';
        if(section.next()) throw new Error('Multiple sections share this name');
        var text=this._mapSection(ids,name,sectionId,description);
        draft.setValue('short_description','Policy guidance | '+name);
        draft.setValue('workflow_state','draft');
        if(text.length>65000) throw new Error('Deduplicated guidance is '+text.length+' characters. Limit is 65000. No draft created.');
        draft.setValue('article_type','markdown');
        draft.setValue('markdown',text);
        var draftId=draft.insert();
        if(!draftId) throw new Error('Draft insert failed '+draft.getLastErrorMessage());
        return String(draftId);
    },

    _htmlBody: function(article){
        // Custom template fields may only be visible on the article's child table.
        var row=article;
        if(!article.isValidField('u_kb_content')){
            var table=article.getRecordClassName();
            if(table && table!=='kb_knowledge'){
                row=new GlideRecordSecure(table);
                if(!row.get(article.getUniqueValue())) throw new Error('Cannot read article on '+table);
            }
        }
        var custom=row.isValidField('u_kb_content') ? row.getValue('u_kb_content') : '';
        return custom && custom.trim() ? custom : article.getValue('text')||'';
    },

    _mapSection: function(ids,name,sectionId,description) {
        var questions=[], evidence=[], sources=[];
        var q=new GlideRecordSecure('sn_smart_asmt_question');
        q.addQuery('section',sectionId);
        q.orderBy('order'); q.query();
        while(q.next()) questions.push({q:'Q'+(questions.length+1),label:q.getValue('label'),guidance:q.getValue('guidance_statement')});
        if(!questions.length) throw new Error('No readable questions');
        var self=this;
        String(ids).trim().toLowerCase().split(/[,;\s]+/).forEach(function(id,i,list){
            if(list.indexOf(id)!==i) return;
            var article=new GlideRecordSecure('kb_knowledge');
            if(!/^[a-f0-9]{32}$/.test(id)||!article.get(id)) throw new Error('Invalid or unreadable article '+id);
            var source=article.getValue('number');
            sources.push('- '+source+' — '+article.getValue('short_description')+' · updated '+article.getValue('sys_updated_on'));
            if(article.getValue('article_type')==='markdown'){
                var markdown=(article.getValue('markdown')||'').replace(/\r/g,'');
                var heading='Introduction', start=evidence.length;
                markdown.split(/\n[ \t]*\n|(?=^#{1,6} )/m).forEach(function(block){
                    var title=/^#{1,6} (.+)(?:\n|$)/.exec(block);
                    if(title){heading=title[1]; block=block.slice(title[0].length);}
                    if(block.trim()) evidence.push({id:'P'+(evidence.length+1),source:source,section:heading,text:block.trim()});
                });
                if(evidence.length===start) throw new Error('No readable Markdown in '+source);
            } else self._normalize(self._htmlBody(article),source,evidence);
        });
        return this._mapEvidence(name,questions,evidence,sources,description);
    },

    _mapEvidence: function(name,questions,evidence,sources,description) {
        var packet={section:String(name),questions:questions,evidence:evidence};
        if(JSON.stringify(packet).length>100000) throw new Error('Use a smaller set of policy articles');
        // Capability and skill configuration IDs are owned by this app's generated keys.
        packet.proposed=this._skill('8bfd08ef624f4a099807bfed60b94fa9','9dd51cfda5224b829833c52f4d0e47cc',packet);
        var reviewed=this._skill('0b4ecd2db8d54e329a23487c7934e2b0','3b82cf8b0e5745108174c02b6aabb501',packet);
        reviewed.forEach(function(row,i){
            if(row.status==='supported' && packet.proposed[i].status!=='supported') row.status='ambiguous';
        });
        var context=evidence.filter(function(p){
            return /\b(definitions|scope|applicability)\b/i.test(p.section) || /^.{0,120}\bapplies to\b/i.test(p.text);
        }).filter(function(p){
            return reviewed.some(function(row){return row.refs.some(function(ref){
                return evidence[Number(ref.slice(1))-1].source===p.source;
            });});
        });
        return this._document(packet,reviewed,sources,context,description);
    },

    _passage: function(text){
        // HTML tables arrive as pipe-delimited rows. Preserve existing Markdown tables.
        var lines=text.split('\n');
        if(lines.some(function(line){return /^\s*\|?\s*:?-{3,}:?\s*\|[\s:|-]+$/.test(line);})) return text;
        function width(line){return line.replace(/\\\|/g,'').split(' | ').length;}
        for(var i=0;i<lines.length-1;i++){
            var columns=width(lines[i]);
            if(columns<2 || !lines.slice(i).every(function(line){return width(line)===columns;})) continue;
            var rows=lines.slice(i).map(function(line){return '| '+line+' |';});
            rows.splice(1,0,'|'+new Array(columns+1).join(' --- |'));
            return (i?lines.slice(0,i).join('\n')+'\n\n':'')+rows.join('\n');
        }
        return lines.join('  \n');
    },

    _document: function(packet,reviewed,sources,context,description){
        var md=['# '+packet.section], self=this;
        if(description) md.push(description);
        md.push('## Sources',sources.join('\n'));
        // Keep the skill's passage IDs and provenance. Only identical extracted text shares a body.
        var needed={},groups=[],byText={};
        reviewed.forEach(function(row){
            row.refs.forEach(function(id){needed[id]=true;});
        });
        function include(p){
            var key='$'+p.text,group=byText[key];
            if(!group){
                group={text:p.text,citations:[]};
                byText[key]=group;
                groups.push(group);
            }
            group.citations.push('**'+p.id+'** — '+p.source+' — '+p.section);
        }
        context.forEach(include);
        packet.evidence.forEach(function(p){
            if(needed[p.id] && context.indexOf(p)<0) include(p);
        });
        if(groups.length){
            md.push('## Policy passages');
            groups.forEach(function(group){
                md.push(group.citations.join('  \n'));
                md.push(self._passage(group.text));
            });
        }
        packet.questions.forEach(function(q,i){
            var row=reviewed[i];
            md.push('## '+q.label);
            if(q.guidance) md.push('**Question guidance** — '+q.guidance);
            if(row.status==='insufficient'){
                md.push('**Policy gap** — No applicable requirement was found in the supplied sources. Seek further guidance before assessing this answer.');
                return;
            }
            if(row.status==='ambiguous') md.push('**Review required** — Coverage is uncertain. Resolve missing or conflicting guidance before assessing this answer.');
            if(row.refs.length) md.push('**Policy passages** — '+row.refs.join(', '));
        });
        return md.join('\n\n');
    },

    type:'PolicyGuidance'
};
