// Retry only a known checkout failure, or a PostgreSQL statement that rolled back.
// Never retry a socket delivery, an ambiguous COMMIT, or an authorization failure.
export const checkoutFailure = (error:unknown) => error instanceof Error &&
  ['timeout exceeded when trying to connect','Connection terminated due to connection timeout'].includes(error.message)
export const lockConflict = (error:unknown) => ['55P03','40P01'].includes(String((error as {code?:string})?.code))

export async function retryAdmission<T>(attempt:()=>Promise<T>, retryable=checkoutFailure):Promise<T>{
  for(let i=0;;i++){
    try{return await attempt()}
    catch(error){
      if(i>=3 || !retryable(error))throw error
      await new Promise<void>(resolve=>setTimeout(resolve,100*2**i))
    }
  }
}
