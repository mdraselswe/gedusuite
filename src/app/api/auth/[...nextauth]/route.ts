import NextAuth from "next-auth";
import { authOptions, decodeLive } from "@/lib/auth";

const handler = NextAuth({ ...authOptions, jwt: { decode: decodeLive } });

export { handler as GET, handler as POST };
