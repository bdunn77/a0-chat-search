from helpers.api import ApiHandler, Input, Output, Request, Response
from usr.plugins.chat_search.helpers.search import search_chats


class SearchChats(ApiHandler):
    """Search all chats for a keyword / phrase and return ranked snippets."""

    async def process(self, input: Input, request: Request) -> Output:
        query = (input.get("query", "") or "").strip()
        if not query:
            return {"ok": True, "query": "", "results": []}

        try:
            results = search_chats(query)
        except Exception as e:
            return Response(f"Search failed: {e}", 500)

        return {
            "ok": True,
            "query": query,
            "count": len(results),
            "results": results,
        }
