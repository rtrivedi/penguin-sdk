import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import taxonomy from "../_shared/iab-taxonomy.json" with {
  type: "json"
};
serve(async (req)=>{
  // CORS headers
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type"
      }
    });
  }
  try {
    const url = new URL(req.url);
    // Parse query parameters
    const tierParam = url.searchParams.get("tier");
    const parentIdParam = url.searchParams.get("parent_id");
    const searchParam = url.searchParams.get("search");
    let filteredCategories = taxonomy.categories;
    // Filter by tier level (1, 2, 3, or 4)
    if (tierParam) {
      const tier = parseInt(tierParam);
      if (tier >= 1 && tier <= 4) {
        filteredCategories = filteredCategories.filter((cat)=>{
          // Category belongs to requested tier if that tier field is set
          // but the next tier is not set (or doesn't exist for tier 4)
          switch(tier){
            case 1:
              return cat.tier_1 && !cat.tier_2;
            case 2:
              return cat.tier_2 && !cat.tier_3;
            case 3:
              return cat.tier_3 && !cat.tier_4;
            case 4:
              return cat.tier_4;
            default:
              return false;
          }
        });
      }
    }
    // Filter by parent ID
    if (parentIdParam) {
      const parentId = parseInt(parentIdParam);
      filteredCategories = filteredCategories.filter((cat)=>cat.parent_id === parentId);
    }
    // Search by name or path (case-insensitive)
    if (searchParam) {
      const searchLower = searchParam.toLowerCase();
      filteredCategories = filteredCategories.filter((cat)=>cat.name && cat.name.toLowerCase().includes(searchLower) || cat.full_path && cat.full_path.toLowerCase().includes(searchLower));
    }
    const response = {
      version: taxonomy.version,
      source: taxonomy.source,
      url: taxonomy.url,
      total: filteredCategories.length,
      categories: filteredCategories
    };
    return new Response(JSON.stringify(response), {
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*"
      }
    });
  } catch (error) {
    console.error("Error in categories endpoint:", error);
    return new Response(JSON.stringify({
      error: "Internal server error",
      message: error.message
    }), {
      status: 500,
      headers: {
        "Content-Type": "application/json",
        "Access-Control-Allow-Origin": "*"
      }
    });
  }
});
