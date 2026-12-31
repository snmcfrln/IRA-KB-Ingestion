// Scripts - Background, Global. Each execution creates a new draft. Run once after preview.
(function () {
    var sourceId = 'REPLACE_WITH_SOURCE_SYS_ID';
    var result = new HTMLKnowledgeToMarkdown().convert(sourceId, {preview: false});
    gs.print('Created draft ' + result.number + ' (' + result.characters + ' characters)');
    gs.print('kb_knowledge.do?sys_id=' + result.sys_id);
})();
