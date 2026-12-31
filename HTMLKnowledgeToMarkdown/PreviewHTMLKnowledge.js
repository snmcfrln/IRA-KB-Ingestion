// Scripts - Background, Global. Output includes article content. Use a private session.
(function () {
    var sourceId = 'REPLACE_WITH_SOURCE_SYS_ID';
    var result = new HTMLKnowledgeToMarkdown().convert(sourceId, {preview: true});
    gs.print('Preview only. ' + result.characters + ' Markdown characters.');
    gs.print(result.markdown);
})();
